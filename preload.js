const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vaultAPI', {
    load: () => ipcRenderer.invoke('vault:load'),
    save: (text) => ipcRenderer.invoke('vault:save', text)
});

contextBridge.exposeInMainWorld('voiceAPI', {
    init: () => ipcRenderer.invoke('voice:init'),
    start: (mode) => ipcRenderer.send('voice:start', mode),
    expect: (phrase) => ipcRenderer.send('voice:expect', phrase),
    sendAudio: (samples) => ipcRenderer.send('voice:audio', samples),
    stop: () => ipcRenderer.invoke('voice:stop'),
    status: () => ipcRenderer.invoke('voice:status'),
    enrollCommit: (keyB64) => ipcRenderer.invoke('voice:enroll-commit', keyB64),
    takeKey: () => ipcRenderer.invoke('voice:take-key'),
    masterOk: () => ipcRenderer.invoke('voice:master-ok'),
    wipe: () => ipcRenderer.invoke('voice:wipe'),
    deleteVoice: () => ipcRenderer.invoke('voice:delete'),
    onEvent: (callback) => {
        ipcRenderer.on('voice:event', (_event, msg) => callback(msg));
    }
});