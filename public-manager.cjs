'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {publicMediaUrl} = require('./public-transport.cjs');
const {downloadPublic, probeMedia, retryable} = require('./public-download.cjs');
const {openQueueStore, uuid} = require('./queue-store.cjs');

const terminal = new Set(['canceled', 'done', 'failed']);

function jobIdentity(url, quality, destination) {
  return createHash('sha256').update(JSON.stringify([url, quality, path.normalize(destination).toLowerCase()])).digest('hex');
}

function startPublicManager({respond, chooseDestination, run = downloadPublic, probe = probeMedia,
  profileId, storageRoot, openStore = openQueueStore}) {
  const jobs = [];
  const active = new Set();
  let concurrency = 3;
  let closing = false;
  let lastUpdate = 0;
  let store;
  let historyWrites = Promise.resolve();
  let commands = Promise.resolve();

  const ready = openStore(profileId, storageRoot).then(async opened => {
    store = opened;
    try {
      const seen = new Set();
      for (const record of store.records) {
        if (!record || !uuid.test(record.id) || seen.has(record.id) ||
            typeof record.name !== 'string' || !/^[a-f0-9]{64}$/.test(record.identity || '')) {
          throw new Error('queue_corrupt');
        }
        seen.add(record.id);
        const job = {id: record.id, name: record.name, identity: record.identity, attempts: record.attempts || 0,
          bytes: 0, speed: 0, percent: null, eta: null, workspace: path.join(store.root, record.id)};
        if (terminal.has(record.state)) {
          job.state = record.state;
          if (job.state === 'done') {
            job.result = record.result;
            job.percent = 100;
          }
          job.error = record.error;
          await clearWorkspace(job).catch(() => {});
        } else if (record.state === 'canceling') {
          job.state = 'checkpoint-pending';
          job.pendingOutcome = {state: 'canceled'};
          job.cancelIntent = true;
          if (typeof record.destination === 'string' && path.isAbsolute(record.destination)) {
            job.destination = record.destination;
          }
        } else {
          job.url = publicMediaUrl(record.url).href;
          job.quality = record.quality;
          job.destination = record.destination;
          if (typeof job.destination !== 'string' || !path.isAbsolute(job.destination) ||
              jobIdentity(job.url, job.quality, job.destination) !== job.identity) throw new Error('queue_corrupt');
          job.state = 'paused';
        }
        jobs.push(job);
      }
      for (const job of jobs) {
        if (job.pendingOutcome) await commitTerminal(job, job.pendingOutcome);
      }
    } catch (error) {
      await store.close();
      store = undefined;
      throw error;
    }
  });
  ready.catch(() => {});

  function persist(target, override, onSaved) {
    const write = historyWrites.then(async () => {
      const snapshot = jobs.map(job => {
        const fields = job === target ? {...job, ...override} : job;
        const {id, name, identity, attempts, result, error} = fields;
        const state = fields.state === 'checkpoint-pending' || (fields.state === 'canceling' && !fields.cancelIntent)
          ? (fields.cancelIntent ? 'canceling' : 'paused') : fields.state;
        const record = {id, name, identity, state, attempts, result, error};
        if (!terminal.has(state) && state !== 'canceling') {
          Object.assign(record, {url: job.url, quality: job.quality, destination: job.destination});
        }
        if (state === 'canceling') record.destination = job.destination;
        return record;
      });
      await store.save(snapshot);
      onSaved?.();
    }).catch(() => { throw new Error('queue_checkpoint_failed'); });
    historyWrites = write.catch(() => {});
    return write;
  }

  function update(immediate = true) {
    const now = Date.now();
    if (closing || (!immediate && now - lastUpdate < 350)) return;
    lastUpdate = now;
    respond({type: 'queue', concurrency, jobs: jobs.map(({id, name, state, attempts, bytes, speed,
      percent, eta, phase, result, error}) => ({id, name, state, attempts, bytes, speed, percent, eta, phase, result, error}))});
  }

  async function clearWorkspace(job) {
    if (job.workspace && path.dirname(job.workspace) === store?.root && path.basename(job.workspace) === job.id) {
      await fs.rm(job.workspace, {recursive: true, force: true, maxRetries: 2});
    }
    if (profileId != null && job.destination && uuid.test(job.id)) {
      await fs.rm(path.join(job.destination, '.xps-' + job.id + '.part'), {force: true});
    }
  }

  function invalidateRetry(job) {
    clearTimeout(job.timer);
    job.timer = undefined;
  }

  function commitTerminal(job, outcome) {
    if (job.checkpoint) return job.checkpoint;
    job.checkpoint = writeTerminal(job, outcome).finally(() => { job.checkpoint = undefined; });
    return job.checkpoint;
  }

  async function writeTerminal(job, outcome) {
    job.state = 'checkpoint-pending';
    job.pendingOutcome = outcome;
    job.speed = 0;
    job.eta = null;
    try {
      await persist(job, outcome, () => {
        job.state = outcome.state;
        job.result = outcome.result;
        job.error = outcome.error;
        job.pendingOutcome = undefined;
        if (outcome.state === 'done') {
          job.percent = 100;
          job.eta = 0;
        }
      });
    } catch {
      job.error = 'queue_checkpoint_failed';
      return false;
    }
    await clearWorkspace(job).catch(() => {});
    if (outcome.state === 'done' && !closing) respond({type: 'completed', name: outcome.result.name});
    return true;
  }

  async function executeJob(job) {
    const signal = job.controller.signal;
    const start = performance.now();
    let transferred = 0;
    let outcome;
    try {
      await persist();
      job.workspace ||= path.join(store.root, job.id);
      signal.throwIfAborted();
      const result = await run(job, {workspace: job.workspace, destination: job.destination, signal,
        durable: profileId != null, report(event) {
        if (event.phase) {
          job.phase = event.phase;
          job.speed = 0;
          job.eta = null;
        }
        if (event.bytes != null) {
          transferred += event.bytes;
          job.bytes = transferred + (event.offset || 0);
          const seconds = Math.max((performance.now() - start) / 1000, 0.05);
          job.speed = Math.floor(transferred / seconds);
          if (event.total > 0) {
            job.percent = Math.min(99, Math.floor(100 * job.bytes / event.total));
            job.eta = job.speed > 0 ? Math.ceil(Math.max(0, event.total - job.bytes) / job.speed) : null;
          } else if (event.count > 0) {
            job.percent = Math.min(99, Math.floor(100 * event.complete / event.count));
            job.eta = event.complete > 0 ? Math.ceil(seconds * (event.count - event.complete) / event.complete) : null;
          }
        }
        update(false);
      }});
      outcome = {state: 'done', result, error: undefined};
    } catch (error) {
      // A transfer can fail while the cancel command is committing its intent.
      // Wait for that decision before retrying or writing a conflicting state.
      if (job.cancelCheckpoint) await job.cancelCheckpoint.catch(() => {});
      if (job.cancelRequested) outcome = {state: 'canceled', error: undefined};
      else if (closing || job.pauseRequested || error?.message === 'queue_checkpoint_failed') {
        job.state = 'paused';
        if (error?.message === 'queue_checkpoint_failed') job.error = error.message;
      }
      else if (retryable(error) && job.attempts < 3) {
        job.state = 'retry-wait';
        const timer = setTimeout(() => {
          if (closing || job.state !== 'retry-wait' || job.timer !== timer) return;
          job.timer = undefined;
          job.state = 'queued';
          pump();
        }, 1000 * 2 ** (job.attempts - 1));
        job.timer = timer;
      } else {
        const code = error?.code || error?.message;
        outcome = {state: 'failed',
          error: typeof code === 'string' && /^[a-z0-9_]+$/i.test(code) ? code : 'download_failed'};
      }
    } finally {
      job.speed = 0;
      if (outcome) await commitTerminal(job, outcome);
      else await persist().catch(() => { job.error = 'queue_checkpoint_failed'; });
    }
  }

  function pump() {
    if (!closing) {
      for (const job of jobs) {
        if (active.size >= concurrency) break;
        if (job.state !== 'queued') continue;
        job.state = 'running';
        job.phase = 'downloading';
        job.attempts++;
        job.pauseRequested = false;
        job.cancelRequested = false;
        job.cancelIntent = false;
        job.controller = new AbortController();
        const running = executeJob(job);
        active.add(running);
        running.finally(() => {
          active.delete(running);
          pump();
        });
      }
    }
    update();
  }

  async function dispatch(message) {
    const {command, requestId} = message;
    await ready;
    if (closing) return;
    let value;
    if (command === 'state') update();
    else if (command === 'probe') {
      if (message.authorized !== true) throw new Error('permission_required');
      value = await probe(message.url, undefined, AbortSignal.timeout(30000));
    } else if (command === 'concurrency') {
      if (!Number.isInteger(message.value) || message.value < 1 || message.value > 8) throw new Error('invalid_concurrency');
      concurrency = message.value;
      pump();
    } else if (command === 'add') {
      if (message.authorized !== true) throw new Error('permission_required');
      if (jobs.length >= 200) {
        const oldestTerminal = jobs.findIndex(job => ['done', 'failed', 'canceled'].includes(job.state));
        if (oldestTerminal < 0) throw new Error('queue_full');
        jobs.splice(oldestTerminal, 1);
      }
      const url = publicMediaUrl(message.url).href;
      if (!/\.(?:mp4|m3u8)$/i.test(new URL(url).pathname)) throw new Error('unsupported_format');
      const quality = message.quality ?? null;
      if (quality !== null && (!Number.isInteger(quality) || quality < 0 || quality > 10000)) throw new Error('invalid_quality');
      const destination = await chooseDestination(message.folder);
      if (closing) throw new Error('manager_closed');
      const identity = jobIdentity(url, quality, destination);
      if (jobs.some(job => job.identity === identity &&
          !['canceled', 'failed'].includes(job.state))) throw new Error('duplicate_download');
      const name = String(message.name || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 80);
      const job = {id: randomUUID(), name: name || '영상', url, quality, destination, identity, state: 'queued',
        attempts: 0, bytes: 0, speed: 0, percent: null, eta: null};
      jobs.push(job);
      try { await persist(); }
      catch (error) { jobs.splice(jobs.indexOf(job), 1); throw error; }
      pump();
    } else if (['pause', 'resume', 'cancel', 'retry-checkpoint'].includes(command)) {
      const job = jobs.find(item => item.id === message.id);
      if (!job) throw new Error('job_not_found');
      if (command === 'pause' && ['queued', 'running', 'retry-wait'].includes(job.state)) {
        invalidateRetry(job);
        if (job.state === 'running') {
          job.pauseRequested = true;
          job.state = 'pausing';
          job.controller.abort();
        } else job.state = 'paused';
      } else if (command === 'resume' && job.state === 'paused') {
        job.state = 'queued';
        job.attempts = 0;
        job.error = undefined;
      } else if (command === 'retry-checkpoint') {
        if (job.state !== 'checkpoint-pending' || !job.pendingOutcome) throw new Error('checkpoint_not_pending');
        if (!await commitTerminal(job, job.pendingOutcome)) {
          update();
          throw new Error('queue_checkpoint_failed');
        }
      } else if (command === 'cancel' && ['queued', 'running', 'paused', 'pausing', 'retry-wait'].includes(job.state)) {
        const previous = job.state;
        const running = previous === 'running' || previous === 'pausing';
        invalidateRetry(job);
        job.state = 'canceling';
        const checkpoint = persist(job, {state: 'canceling', cancelIntent: true}, () => {
          job.cancelIntent = true;
          if (running) job.cancelRequested = true;
        });
        job.cancelCheckpoint = checkpoint;
        try {
          await checkpoint;
        } catch (error) {
          if (job.state === 'canceling') job.state = previous === 'retry-wait' ? 'paused' : previous;
          update();
          throw error;
        } finally {
          job.cancelCheckpoint = undefined;
        }
        if (running) {
          job.controller.abort();
        } else {
          if (!await commitTerminal(job, {state: 'canceled', error: undefined})) {
            update();
            throw new Error('queue_checkpoint_failed');
          }
        }
      }
      if (command === 'pause' || command === 'resume') await persist();
      pump();
    } else throw new Error('invalid_command');
    if (!closing) respond({type: 'reply', requestId, value});
  }

  return {
    receive(message) {
      const handle = () => dispatch(message).catch(error => {
        if (closing) return;
        const token = error?.code || error?.message;
        respond({type: 'reply', requestId: message.requestId,
          error: typeof token === 'string' && /^[a-z0-9_]+$/i.test(token) ? token : 'request_failed'});
      });
      if (message.command === 'probe') handle();
      else commands = commands.then(handle, handle);
    },
    async close() {
      closing = true;
      await ready.catch(() => {});
      await commands.catch(() => {});
      for (const job of jobs) {
        invalidateRetry(job);
        job.controller?.abort();
      }
      await Promise.allSettled(active);
      await historyWrites;
      await store?.close();
    }
  };
}

module.exports = {startPublicManager};
