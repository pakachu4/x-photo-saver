'use strict';

async function runDownloadQueue(items, run, {concurrency = 3, retries = 2, onUpdate = () => {}} = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error('invalid_concurrency');
  const jobs = items.map((item, index) => ({
    item, index, state: 'queued', attempts: 0, bytes: 0, speed: 0, progress: null
  }));
  let next = 0;
  let lastUpdate = 0;
  const emit = (immediate = false) => {
    const now = Date.now();
    if (!immediate && now - lastUpdate < 200) return;
    lastUpdate = now;
    onUpdate(jobs.map(({item, ...info}) => info));
  };
  async function worker() {
    while (next < jobs.length) {
      const job = jobs[next++];
      for (;;) {
        job.state = 'running';
        job.attempts++;
        job.bytes = 0;
        job.speed = 0;
        job.progress = null;
        const start = performance.now();
        emit(true);
        try {
          job.result = await run(job.item, (bytes, totalBytes) => {
            job.bytes += bytes;
            job.speed = Math.round(job.bytes / Math.max((performance.now() - start) / 1000, 0.001));
            job.progress = totalBytes > 0 ? Math.min(99, Math.floor(job.bytes * 100 / totalBytes)) : null;
            emit();
          });
          job.state = 'done';
          job.progress = 100;
          break;
        } catch (error) {
          if (error?.retryable !== true || job.attempts > retries) {
            job.state = 'failed';
            break;
          }
          job.state = 'retrying';
          emit(true);
          await new Promise(resolve => setTimeout(resolve, 250 * 2 ** (job.attempts - 1)));
        }
      }
      emit(true);
    }
  }
  emit(true);
  await Promise.all(Array.from({length: Math.min(concurrency, jobs.length)}, worker));
  return jobs.map(({item, ...info}) => info);
}

module.exports = {runDownloadQueue};
