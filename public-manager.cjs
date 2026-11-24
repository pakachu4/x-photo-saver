'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {publicMediaUrl} = require('./public-transport.cjs');
const {downloadPublic, probeMedia, retryable} = require('./public-download.cjs');

function startPublicManager({respond, chooseDestination, run = downloadPublic, probe = probeMedia}) {
  const root = fs.mkdtemp(path.join(os.tmpdir(), 'xps-manager-'));
  const jobs = [];
  const active = new Set();
  let concurrency = 3;
  let closing = false;
  let lastUpdate = 0;

  function update(immediate = true) {
    const now = Date.now();
    if (closing || (!immediate && now - lastUpdate < 350)) return;
    lastUpdate = now;
    respond({type: 'queue', concurrency, jobs: jobs.map(({id, name, state, attempts, bytes, speed,
      percent, eta, phase, result, error}) => ({id, name, state, attempts, bytes, speed, percent, eta, phase, result, error}))});
  }

  async function clearWorkspace(job) {
    if (job.workspace && path.dirname(job.workspace) === await root) {
      await fs.rm(job.workspace, {recursive: true, force: true, maxRetries: 2});
    }
  }

  async function executeJob(job) {
    const signal = job.controller.signal;
    const start = performance.now();
    let transferred = 0;
    try {
      job.workspace ||= path.join(await root, job.id);
      signal.throwIfAborted();
      job.result = await run(job, {workspace: job.workspace, destination: job.destination, signal, report(event) {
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
      job.state = 'done';
      job.percent = 100;
      job.eta = 0;
      if (!closing) respond({type: 'completed', name: job.result.name});
    } catch (error) {
      if (job.cancelRequested || closing) job.state = 'canceled';
      else if (job.pauseRequested) job.state = 'paused';
      else if (retryable(error) && job.attempts < 3) {
        job.state = 'retry-wait';
        job.timer = setTimeout(() => {
          job.state = 'queued';
          pump();
        }, 1000 * 2 ** (job.attempts - 1));
      } else {
        job.state = 'failed';
        const code = error?.code || error?.message;
        job.error = typeof code === 'string' && /^[a-z0-9_]+$/i.test(code) ? code : 'download_failed';
      }
    } finally {
      job.speed = 0;
      if (['canceled', 'done', 'failed'].includes(job.state)) await clearWorkspace(job).catch(() => {});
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
      if (jobs.some(job => job.url === url && job.quality === quality && job.destination === destination &&
          !['canceled', 'failed'].includes(job.state))) throw new Error('duplicate_download');
      const name = String(message.name || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 80);
      jobs.push({id: randomUUID(), name: name || '영상', url, quality, destination, state: 'queued', attempts: 0,
        bytes: 0, speed: 0, percent: null, eta: null});
      pump();
    } else if (['pause', 'resume', 'cancel'].includes(command)) {
      const job = jobs.find(item => item.id === message.id);
      if (!job) throw new Error('job_not_found');
      if (command === 'pause' && ['queued', 'running', 'retry-wait'].includes(job.state)) {
        clearTimeout(job.timer);
        if (job.state === 'running') {
          job.pauseRequested = true;
          job.state = 'pausing';
          job.controller.abort();
        } else job.state = 'paused';
      } else if (command === 'resume' && job.state === 'paused') {
        job.state = 'queued';
        job.attempts = 0;
      } else if (command === 'cancel' && !['done', 'failed', 'canceled'].includes(job.state)) {
        clearTimeout(job.timer);
        if (['running', 'pausing', 'canceling'].includes(job.state)) {
          job.cancelRequested = true;
          job.state = 'canceling';
          job.controller.abort();
        } else {
          job.state = 'canceled';
          await clearWorkspace(job).catch(() => {});
        }
      }
      pump();
    } else throw new Error('invalid_command');
    if (!closing) respond({type: 'reply', requestId, value});
  }

  return {
    receive(message) {
      dispatch(message).catch(error => {
        if (closing) return;
        const token = error?.code || error?.message;
        respond({type: 'reply', requestId: message.requestId,
          error: typeof token === 'string' && /^[a-z0-9_]+$/i.test(token) ? token : 'request_failed'});
      });
    },
    async close() {
      closing = true;
      for (const job of jobs) {
        clearTimeout(job.timer);
        job.controller?.abort();
      }
      await Promise.allSettled(active);
      const folder = await root;
      if (path.dirname(folder) === path.resolve(os.tmpdir()) && path.basename(folder).startsWith('xps-manager-')) {
        await fs.rm(folder, {recursive: true, force: true, maxRetries: 2});
      }
    }
  };
}

module.exports = {startPublicManager};
