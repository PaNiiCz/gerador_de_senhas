const { app, BrowserWindow, ipcMain, Menu, session } = require('electron');
const path = require('path');
const fs = require('fs');

// App instalado: usa a MESMA pasta de dados do "npm start" (cofre, voz e chave).
// Precisa vir antes de qualquer uso do userData.
if (app.isPackaged) {
    app.setPath('userData', path.join(app.getPath('appData'), 'luminous-vault'));
}

const voiceEngine = require('./voice-engine');

let mainWindow;

const vaultPath = () => path.join(app.getPath('userData'), 'cofre.json');

// Libera SÓ o microfone (áudio) e a ESCRITA na área de transferência (botão copiar).
// Câmera, leitura da área de transferência e qualquer outra permissão ficam negadas.
function setupPermissions() {
    const ses = session.defaultSession;

    ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
        if (permission === 'clipboard-sanitized-write') {
            callback(true);
            return;
        }
        const types = (details && details.mediaTypes) || [];
        const onlyAudio = permission === 'media' && types.length > 0 && types.every(t => t === 'audio');
        callback(onlyAudio);
    });

    ses.setPermissionCheckHandler((_wc, permission, _origin, details) => {
        if (permission === 'clipboard-sanitized-write') return true;
        return permission === 'media' && !!details && details.mediaType !== 'video';
    });
}

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 760,
        height: 820,
        minWidth: 420,
        minHeight: 560,
        backgroundColor: '#131313',
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });

    Menu.setApplicationMenu(null);
    mainWindow.loadFile('index.html');

    // Bloqueia abrir janelas/sites externos dentro do app
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', e => e.preventDefault());
}

// Só uma janela do app por vez
if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', () => {
        if (mainWindow) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.focus();
        }
    });
    app.whenReady().then(() => {
        setupPermissions();
        createWindow();
    });
    app.on('window-all-closed', () => app.quit());
}

// ---- Arquivo do cofre (já chega criptografado) ----
ipcMain.handle('vault:load', () => {
    try {
        return fs.readFileSync(vaultPath(), 'utf8');
    } catch (e) {
        return null;
    }
});

ipcMain.handle('vault:save', (_event, text) => {
    if (typeof text !== 'string' || text.length > 5000000) throw new Error('invalid');
    const file = vaultPath();
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');   // cópia de segurança
    fs.writeFileSync(file + '.tmp', text, 'utf8');
    fs.renameSync(file + '.tmp', file);                               // troca atômica
});

// ---- Voz (transcrição, cadastro, teste e desbloqueio por voz) ----
let warnedAudioFormat = false;

function fromMainWindow(event) {
    return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

ipcMain.handle('voice:init', async (event) => {
    if (!fromMainWindow(event)) return { ok: false, code: 'DENIED' };
    return voiceEngine.init();
});

ipcMain.on('voice:start', (event, mode) => {
    if (!fromMainWindow(event)) return;
    voiceEngine.start(msg => {
        if (!event.sender.isDestroyed()) event.sender.send('voice:event', msg);
    }, typeof mode === 'string' ? mode : 'transcribe');
});

// A tela avisa qual frase está sendo pedida, para o motor conferir as palavras
ipcMain.on('voice:expect', (event, phrase) => {
    if (!fromMainWindow(event)) return;
    if (typeof phrase !== 'string' || phrase.length > 200) return;
    voiceEngine.setExpected(phrase);
});

ipcMain.on('voice:audio', (event, samples) => {
    if (!fromMainWindow(event)) return;
    if (!(samples instanceof Float32Array)) {
        if (!warnedAudioFormat) {
            warnedAudioFormat = true;
            console.warn('[voz] áudio recebido em formato inesperado:', Object.prototype.toString.call(samples));
        }
        return;
    }
    if (samples.length === 0 || samples.length > 32000) return;
    voiceEngine.feed(samples);
});

ipcMain.handle('voice:stop', async (event) => {
    if (!fromMainWindow(event)) return false;
    await voiceEngine.stop();
    return true;
});

ipcMain.handle('voice:status', (event) => {
    if (!fromMainWindow(event)) return null;
    return voiceEngine.status();
});

// Salva a voz e a chave do cofre (a tela manda a chave depois de conferir a senha mestra)
ipcMain.handle('voice:enroll-commit', (event, keyB64) => {
    if (!fromMainWindow(event)) return { ok: false, code: 'DENIED' };
    return voiceEngine.enrollCommit(typeof keyB64 === 'string' && keyB64.length <= 100 ? keyB64 : '');
});

// Entrega a chave do cofre SÓ se a voz acabou de ser aprovada (vale uma vez)
ipcMain.handle('voice:take-key', (event) => {
    if (!fromMainWindow(event)) return null;
    return voiceEngine.takeKey();
});

// Entrou com a senha mestra: zera o contador de tentativas erradas da voz
ipcMain.handle('voice:master-ok', (event) => {
    if (!fromMainWindow(event)) return false;
    voiceEngine.resetFails();
    return true;
});

// Apaga voz + chave guardada (backup importado ou cofre novo)
ipcMain.handle('voice:wipe', (event) => {
    if (!fromMainWindow(event)) return { ok: false, code: 'DENIED' };
    return voiceEngine.deleteVoiceprint();
});

ipcMain.handle('voice:delete', (event) => {
    if (!fromMainWindow(event)) return { ok: false, code: 'DENIED' };
    return voiceEngine.deleteVoiceprint();
});