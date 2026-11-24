'use strict';
{
  let port;
  let requestId = 0;
  let writes = Promise.resolve();
  let profile;
  const pending = new Map();

  function profileId() {
    profile ||= chrome.storage.local.get('publicDownloadProfile').then(async ({publicDownloadProfile}) => {
      if (publicDownloadProfile) return publicDownloadProfile;
      const id = crypto.randomUUID();
      await chrome.storage.local.set({publicDownloadProfile: id});
      return id;
    }).catch(error => { profile = undefined; throw error; });
    return profile;
  }

  function setQueue(data) {
    writes = writes.then(() => chrome.storage.session.set({publicDownloadQueue: data})).catch(() => {});
  }

  function ensureManager(profileId) {
    if (port) return port;
    const connected = chrome.runtime.connectNative('com.xphotosaver.video');
    port = connected;
    connected.onMessage.addListener(message => {
      if (message.type === 'queue') setQueue({concurrency: message.concurrency, jobs: message.jobs});
      if (message.type === 'completed') {
        chrome.notifications.create({
          type: 'basic', title: '영상 저장 완료', message: message.name,
          iconUrl: chrome.runtime.getURL('download-icon.png')
        }).catch(() => {});
      }
      if (message.type === 'reply') {
        const finish = pending.get(message.requestId);
        if (!finish) return;
        pending.delete(message.requestId);
        finish(message.error ? {error: message.error} : {value: message.value});
      }
    });
    connected.onDisconnect.addListener(() => {
      const unavailable = chrome.runtime.lastError;
      if (port !== connected) return;
      port = undefined;
      for (const finish of pending.values()) finish({error: 'manager_disconnected'});
      pending.clear();
      writes = writes.then(async () => {
        const {publicDownloadQueue} = await chrome.storage.session.get('publicDownloadQueue');
        const jobs = (publicDownloadQueue?.jobs || []).map(job =>
          ['done', 'failed', 'canceled'].includes(job.state) ? job : {...job, state: 'interrupted'});
        await chrome.storage.session.set({publicDownloadQueue: {...publicDownloadQueue, jobs,
          disconnected: Boolean(unavailable)}});
      }).catch(() => {});
    });
    connected.postMessage({action: 'public-manager', profileId});
    return port;
  }

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    const managerCommand = message?.type === 'public-download-command' && sender.url === chrome.runtime.getURL('manager.html');
    const detectedAdd = message?.type === 'public-detected-add' && sender.url === chrome.runtime.getURL('popup.html');
    if (!managerCommand && !detectedAdd) return;
    const id = ++requestId;
    const dispatch = async () => {
      const command = {...message.payload, requestId: id};
      if (detectedAdd) {
        command.command = 'add';
        command.quality = null;
      }
      const {saveFolder, publicDownloadConcurrency} = await chrome.storage.local.get(['saveFolder', 'publicDownloadConcurrency']);
      const idForProfile = await profileId();
      const starting = !port;
      const active = ensureManager(idForProfile);
      if (starting && Number.isInteger(publicDownloadConcurrency)) active.postMessage({command: 'concurrency', value: publicDownloadConcurrency});
      if (command.command === 'add') command.folder = saveFolder;
      if (command.command === 'concurrency') {
        if (!Number.isInteger(command.value) || command.value < 1 || command.value > 8) return {error: 'invalid_concurrency'};
        await chrome.storage.local.set({publicDownloadConcurrency: command.value});
      }
      pending.set(id, respond);
      active.postMessage(command);
      return null;
    };
    dispatch().then(result => { if (result) respond(result); }, () => {
      pending.delete(id);
      respond({error: 'manager_disconnected'});
    });
    return true;
  });
}
