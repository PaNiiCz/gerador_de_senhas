/**
 * voice.js — Etapa 4: microfone, transcrição, cadastro, teste e desbloqueio por voz
 * (O áudio NÃO é gravado nem salvo. Tudo roda offline no seu PC.)
 */
const Mic = (() => {
    let stream = null;
    let audioCtx = null;
    let analyser = null;
    let rafId = null;
    let deviceName = '';
    let asrCtx = null;
    let processor = null;

    async function start(onLevel, onAudio) {
        if (stream) return deviceName;

        // Sem filtros do Windows: para reconhecer a voz, o áudio cru é melhor
        stream = await navigator.mediaDevices.getUserMedia({
            audio: {
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                channelCount: 1
            }
        });

        const track = stream.getAudioTracks()[0];
        deviceName = (track && track.label) || 'Microfone padrão';

        // ---- Caminho 1: medidor de volume (igual ao da Etapa 1) ----
        audioCtx = new AudioContext();
        if (audioCtx.state === 'suspended') await audioCtx.resume();

        const source = audioCtx.createMediaStreamSource(stream);

        const highpass = audioCtx.createBiquadFilter();
        highpass.type = 'highpass';
        highpass.frequency.value = 150;

        const lowpass = audioCtx.createBiquadFilter();
        lowpass.type = 'lowpass';
        lowpass.frequency.value = 4000;

        analyser = audioCtx.createAnalyser();
        analyser.fftSize = 1024;

        source.connect(highpass);
        highpass.connect(lowpass);
        lowpass.connect(analyser);

        const data = new Float32Array(analyser.fftSize);
        const loop = () => {
            analyser.getFloatTimeDomainData(data);
            let sum = 0;
            for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
            onLevel(Math.sqrt(sum / data.length));   // volume médio (0 a 1)
            rafId = requestAnimationFrame(loop);
        };
        loop();

        // ---- Caminho 2: áudio a 16 kHz para a transcrição ----
        if (onAudio) {
            try {
                asrCtx = new AudioContext({ sampleRate: 16000 });
                if (asrCtx.state === 'suspended') await asrCtx.resume();

                const asrSource = asrCtx.createMediaStreamSource(stream);
                processor = asrCtx.createScriptProcessor(2048, 1, 1);
                processor.onaudioprocess = (e) => {
                    onAudio(new Float32Array(e.inputBuffer.getChannelData(0)));
                };
                asrSource.connect(processor);
                processor.connect(asrCtx.destination);   // sai silêncio, só mantém o processamento ligado
            } catch (err) {
                stop();
                const e = new Error((err && err.message) || String(err));
                e.name = 'AsrCaptureError';
                throw e;
            }
        }

        return deviceName;
    }

    function stop() {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = null;
        if (processor) {
            processor.onaudioprocess = null;
            try { processor.disconnect(); } catch (e) {}
        }
        processor = null;
        if (asrCtx) asrCtx.close().catch(() => {});
        asrCtx = null;
        if (stream) stream.getTracks().forEach(t => t.stop());
        stream = null;
        if (audioCtx) audioCtx.close().catch(() => {});
        audioCtx = null;
        analyser = null;
    }

    return { start, stop, isOn: () => !!stream };
})();

// ============================================
// TELA DE TESTE DO MICROFONE
// ============================================
(function voiceTestUI() {
    const voiceBtn  = document.getElementById('voiceBtn');
    const viewVoice = document.getElementById('view-voice');
    const micToggle = document.getElementById('micToggle');
    const micBack   = document.getElementById('micBack');
    const micFill   = document.getElementById('micFill');
    const micDevice = document.getElementById('micDevice');
    const micMsg    = document.getElementById('micMsg');

    // Caixa de transcrição (criada aqui, entre os números e os botões)
    const micText = document.createElement('div');
    micText.className = 'mic-transcript';
    micText.setAttribute('aria-live', 'polite');
    const buttonRow = micToggle.parentElement;
    buttonRow.parentElement.insertBefore(micText, buttonRow);

    const hint = viewVoice.querySelector('.hint');
    if (hint) hint.textContent = 'Clique em Iniciar, espere o "Pronto!" e fale. O que você falar aparece na caixa abaixo.';

    const CALIBRATION_MS = 1200;      // tempo mínimo medindo o ruído de fundo
    const CALIBRATION_MAX_MS = 4000;  // tempo máximo esperando áudio válido
    const MIN_CALIB_SAMPLES = 30;     // quantidade mínima de medidas válidas
    const SILENCE_DB = -90;           // abaixo disso = silêncio digital (ignorado)
    const GATE_MARGIN_DB = 5;         // quantos dB acima do ruído já conta como "voz"
    const MIN_GATE_DB = -55;          // limite mínimo
    const TOP_DB = -15;               // nível em que a barra fica cheia
    const HOLD_MS = 1000;             // tempo até voltar a dizer "silêncio"
    const PEAK_WINDOW_MS = 2000;      // janela do "pico" mostrado nos números

    let deviceLabel = '';
    let calibrating = false;
    let calibStart = 0;
    let calibSamples = [];
    let noiseDb = -60;
    let gateDb = MIN_GATE_DB;
    let shown = 0;
    let lastVoiceAt = 0;
    let lastState = '';
    let peakDb = -100;
    let peakAt = 0;
    let lastDebugAt = 0;

    // transcrição
    let asrOn = false;
    let finals = [];
    let partialText = '';
    let notice = '';
    let vadOn = false;                // o detector de fala (VAD) está ouvindo fala agora?

    function setMsg(text, ok = false) {
        micMsg.textContent = text;
        micMsg.classList.toggle('ok', ok);
    }

    // ---------- caixa de transcrição ----------
    function renderTranscript() {
        micText.textContent = '';

        if (notice) {
            const n = document.createElement('div');
            n.className = 'line notice';
            n.textContent = notice;
            micText.appendChild(n);
        }

        finals.forEach(f => {
            const line = document.createElement('div');
            line.className = 'line';
            line.textContent = f.text;
            if (f.ms !== undefined) {
                const meta = document.createElement('span');
                meta.className = 'meta';
                meta.textContent = 'entendido em ' + (f.ms / 1000).toFixed(1).replace('.', ',') +
                    ' s (áudio de ' + f.seconds.toFixed(1).replace('.', ',') + ' s)';
                line.appendChild(meta);
            }
            micText.appendChild(line);
        });

        if (partialText) {
            const p = document.createElement('div');
            p.className = 'line partial';
            p.textContent = partialText;
            micText.appendChild(p);
        }

        if (!notice && !finals.length && !partialText) {
            const e = document.createElement('div');
            e.className = 'line notice';
            e.textContent = 'O que você falar vai aparecer aqui.';
            micText.appendChild(e);
        }

        micText.scrollTop = micText.scrollHeight;
    }

    function handleVoiceEvent(msg) {
        if (!msg) return;
        if (msg.type === 'vad') {
            vadOn = !!msg.on;          // só atualiza o indicador; não mexe na caixa de texto
            return;
        }
        if (msg.type === 'partial') {
            partialText = msg.text;
        } else if (msg.type === 'final') {
            partialText = '';
            if (msg.text) {
                finals.push({ text: msg.text, ms: msg.ms, seconds: msg.seconds });
                if (finals.length > 20) finals.shift();
            }
        } else if (msg.type === 'error') {
            setMsg('Erro na transcrição: ' + msg.message);
            return;
        }
        renderTranscript();
    }

    if (window.voiceAPI) window.voiceAPI.onEvent(handleVoiceEvent);
    renderTranscript();

    function initErrorText(res) {
        if (!res) return 'O reconhecimento de voz não respondeu.';
        if (res.code === 'MODEL_MISSING')
            return 'Faltam arquivos do modelo de voz na pasta ' + res.dir + ' (' + res.missing.join(', ') +
                '). Refaça o Passo 2 do download. O medidor de volume continua funcionando.';
        if (res.code === 'ADDON_MISSING')
            return 'O pacote de voz não está instalado. Rode "npm install sherpa-onnx-node" na pasta do projeto. Detalhe: ' + res.message;
        if (res.code === 'LOAD_FAILED')
            return 'Não consegui carregar o modelo de voz. Detalhe: ' + res.message;
        return 'Não foi possível iniciar o reconhecimento de voz (' + (res.code || 'erro') + ').';
    }

    // ---------- medidor de volume (igual à Etapa 1) ----------
    function toDb(rms) {
        return rms < 0.00001 ? -100 : 20 * Math.log10(rms);
    }

    function finishCalibration() {
        calibrating = false;
        const enough = calibSamples.length >= MIN_CALIB_SAMPLES;

        if (enough) {
            calibSamples.sort((a, b) => a - b);
            const idx = Math.min(calibSamples.length - 1, Math.floor(calibSamples.length * 0.9));
            noiseDb = calibSamples[idx];
        } else {
            noiseDb = -60;
        }

        gateDb = Math.max(noiseDb + GATE_MARGIN_DB, MIN_GATE_DB);
        lastState = '';

        if (!enough) setMsg('Não consegui medir o ruído de fundo. Clique em Parar e Iniciar.');
        else if (noiseDb > -35) setMsg('Ambiente barulhento. Tente um lugar mais silencioso e clique em Parar e Iniciar.');
        else setMsg('Pronto! Agora fale normalmente.', true);
    }

    function onLevel(rms) {
        const db = toDb(rms);
        const now = performance.now();

        if (calibrating) {
            if (db > SILENCE_DB) calibSamples.push(db);
            const elapsed = now - calibStart;
            const ready = elapsed >= CALIBRATION_MS && calibSamples.length >= MIN_CALIB_SAMPLES;
            if (ready || elapsed >= CALIBRATION_MAX_MS) finishCalibration();
            return;
        }

        if (db > peakDb || now - peakAt > PEAK_WINDOW_MS) {
            peakDb = db;
            peakAt = now;
        }

        const span = Math.max(10, TOP_DB - gateDb);
        let target = ((db - gateDb) / span) * 100;
        target = Math.max(0, Math.min(100, target));

        shown += (target - shown) * (target > shown ? 0.8 : 0.2);
        if (shown < 1) shown = 0;

        micFill.style.width = shown.toFixed(0) + '%';
        micFill.classList.toggle('hot', db > -10);

        let state;
        if (db > -10) {
            state = 'loud';
            lastVoiceAt = now;
        } else if (shown >= 15) {
            state = 'voice';
            lastVoiceAt = now;
        } else if (now - lastVoiceAt > HOLD_MS) {
            state = 'silence';
        } else {
            state = lastState || 'silence';
        }

        if (state !== lastState) {
            lastState = state;
            if (state === 'loud') setMsg('Volume alto demais. Afaste um pouco o microfone.');
            else if (state === 'voice') setMsg('Voz detectada.', true);
            else setMsg('');
        }

        if (now - lastDebugAt > 200) {
            lastDebugAt = now;
            micDevice.textContent =
                'ruído ' + Math.round(noiseDb) + ' · limite ' + Math.round(gateDb) +
                ' · agora ' + Math.round(db) + ' · pico ' + Math.round(peakDb) + ' (dB)' +
                (asrOn ? ' · VAD: ' + (vadOn ? 'SIM' : 'não') : '');
        }
    }

    function friendlyError(err) {
        if (err && err.name === 'NotAllowedError')
            return 'Microfone bloqueado. No Windows: Configurações > Privacidade e segurança > Microfone, e ligue "Permitir que aplicativos de desktop acessem seu microfone".';
        if (err && err.name === 'NotFoundError')
            return 'Nenhum microfone encontrado. Conecte um e tente de novo.';
        if (err && err.name === 'AsrCaptureError')
            return 'Não consegui preparar o áudio para a transcrição: ' + err.message;
        return 'Não foi possível abrir o microfone.';
    }

    async function startMic() {
        micToggle.disabled = true;

        finals = [];
        partialText = '';
        notice = '';
        vadOn = false;
        renderTranscript();

        // 1) carrega o reconhecimento de voz (na primeira vez leva alguns segundos)
        asrOn = false;
        if (window.voiceAPI) {
            setMsg('Carregando o reconhecimento de voz... (na primeira vez pode levar alguns segundos)');
            try {
                const res = await window.voiceAPI.init();
                asrOn = !!(res && res.ok);
                if (!asrOn) notice = initErrorText(res);
            } catch (err) {
                notice = 'Erro ao iniciar o reconhecimento de voz: ' + ((err && err.message) || err);
            }
        } else {
            notice = 'A ponte de voz não foi carregada (confira se o preload.js foi substituído).';
        }
        renderTranscript();

        // 2) prepara a calibração ANTES de abrir o microfone
        calibrating = true;
        calibStart = performance.now();
        calibSamples = [];
        shown = 0;
        lastVoiceAt = 0;
        lastState = '';
        peakDb = -100;
        peakAt = 0;
        lastDebugAt = 0;
        micFill.style.width = '0%';
        micFill.classList.remove('hot');
        setMsg('Calibrando... fique em silêncio por 1 segundo.');

        try {
            if (asrOn) window.voiceAPI.start('transcribe');
            deviceLabel = await Mic.start(onLevel, asrOn ? (samples) => window.voiceAPI.sendAudio(samples) : null);
            micDevice.textContent = 'Usando: ' + deviceLabel;
            micToggle.textContent = 'Parar';
        } catch (err) {
            Mic.stop();
            calibrating = false;
            if (asrOn) window.voiceAPI.stop();
            setMsg(friendlyError(err));
        } finally {
            micToggle.disabled = false;
        }
    }

    async function stopMic() {
        Mic.stop();
        calibrating = false;
        shown = 0;
        vadOn = false;
        micFill.style.width = '0%';
        micFill.classList.remove('hot');
        micToggle.textContent = 'Iniciar';
        micDevice.textContent = '';
        setMsg('');
        lastState = '';

        if (asrOn) {
            try { await window.voiceAPI.stop(); } catch (e) {}   // entrega a última frase
        }
    }

    micToggle.addEventListener('click', () => (Mic.isOn() ? stopMic() : startMic()));

    voiceBtn.addEventListener('click', () => {
        ui.viewLock.hidden = true;     // "ui" vem do app.js
        viewVoice.hidden = false;
    });

    micBack.addEventListener('click', () => {
        stopMic();
        viewVoice.hidden = true;
        ui.viewLock.hidden = false;
        ui.masterInput.focus();
    });
})();

// ============================================
// ETAPA 4: CADASTRAR, TESTAR E ENTRAR POR VOZ
// ============================================
(function voiceprintUI() {
    const viewVoice = document.getElementById('view-voice');
    const bottom = viewVoice.parentElement;
    const micToggle = document.getElementById('micToggle');
    const micMsg = document.getElementById('micMsg');

    const WORDS = [
        'janela', 'cavalo', 'bateria', 'sorvete', 'ponte', 'garfo', 'nuvem', 'tijolo',
        'relógio', 'floresta', 'pássaro', 'caderno', 'montanha', 'bicicleta', 'cenoura',
        'espelho', 'tempestade', 'violão', 'laranja', 'telhado', 'camisa', 'trovão',
        'biblioteca', 'mochila', 'estrela', 'cachorro', 'tapete', 'cadeira', 'jardim',
        'navio', 'martelo', 'chuveiro', 'padaria', 'semáforo', 'lanterna', 'abacate',
        'travesseiro', 'foguete', 'guitarra', 'aranha', 'balão', 'moeda', 'corrente',
        'vassoura', 'pirulito', 'caminhão', 'sombra', 'tesoura', 'biscoito', 'cobertor',
        'trilho', 'escada', 'pimenta', 'castelo', 'gaveta', 'lagoa', 'cereja', 'poeira',
        'buzina', 'esquina'
    ];

    const STYLES = [
        'Voz normal',
        'Voz grave',
        'Voz mais aguda',
        'Falando rápido',
        'Falando devagar',
        'Voz baixa (sem sussurrar)',
        'Perto do microfone',
        'Voz normal, um pouco mais longe'
    ];

    // ---------- utilidades ----------
    function el(tag, cls, text) {
        const e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined) e.textContent = text;
        return e;
    }

    function btn(label) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = label;
        return b;
    }

    const fmt = n => n.toFixed(2).replace('.', ',');

    function phrase5() {
        const out = [];
        while (out.length < 5) {
            const w = WORDS[secureInt(WORDS.length)];   // secureInt vem do script.js
            if (!out.includes(w)) out.push(w);
        }
        return out.join(' ');
    }

    // mostra a frase na caixa E avisa o motor qual frase conferir
    function showPhrase(view) {
        const p = phrase5();
        view.boxText.textContent = p;
        if (window.voiceAPI) window.voiceAPI.expect(p);
    }

    function makeView(title) {
        const section = document.createElement('section');
        section.hidden = true;
        const stack = el('div', 'stack');
        const hint = el('p', 'hint');
        const box = el('div', 'vp-phrase');
        const boxStyle = el('span', 'vp-style');
        const boxText = el('span');
        box.append(boxStyle, boxText);
        const meter = el('div', 'mic-meter');
        const fill = el('div', 'mic-meter-fill');
        meter.appendChild(fill);
        const heard = el('p', 'mic-device');     // mostra o que o programa ouviu
        const msg = el('p', 'msg');
        stack.append(hint, box, meter, heard);
        section.append(el('h4', '', title), stack);
        bottom.appendChild(section);
        return { section, stack, hint, boxStyle, boxText, fill, heard, msg };
    }

    function setMsg(view, text, ok = false) {
        view.msg.textContent = text;
        view.msg.classList.toggle('ok', ok);
    }

    function setHeard(view, text) {
        view.heard.textContent = text || '';
    }

    function wrongWordsText(s) {
        return 'Palavras diferentes (acertou ' + s.matched + ' de ' + s.total +
            '). Fale exatamente a frase mostrada.';
    }

    function masterErrorText(err) {
        if (err && err.message === 'WRONG_PASSWORD') return 'Senha mestra incorreta.';
        if (err && err.message === 'NO_VAULT') return 'Crie o cofre (senha mestra) antes de cadastrar a voz.';
        return 'Não foi possível conferir a senha mestra.';
    }

    // ---------- sessão de microfone (compartilhada) ----------
    let handler = null;
    if (window.voiceAPI) window.voiceAPI.onEvent(msg => { if (handler) handler(msg); });

    function meterUpdate(fill) {
        return rms => {
            const db = rms < 0.00001 ? -100 : 20 * Math.log10(rms);
            const pct = Math.max(0, Math.min(100, ((db + 55) / 40) * 100));
            fill.style.width = pct.toFixed(0) + '%';
            fill.classList.toggle('hot', db > -10);
        };
    }

    async function openSession(mode, fill) {
        if (!window.voiceAPI) throw new Error('A ponte de voz não foi carregada (confira o preload.js).');
        const res = await window.voiceAPI.init();
        if (!res || !res.ok) {
            throw new Error('Não consegui carregar o reconhecimento de voz. Use "Iniciar" na tela do microfone para ver o detalhe.');
        }
        if (!res.speaker) {
            throw new Error(res.speakerError === 'MISSING'
                ? 'Falta o arquivo nemo_en_titanet_small.onnx na pasta luminous-modelos (Passo 1).'
                : 'Não consegui carregar o modelo de voz: ' + res.speakerError);
        }
        window.voiceAPI.start(mode);
        try {
            await Mic.start(meterUpdate(fill), samples => window.voiceAPI.sendAudio(samples));
        } catch (err) {
            Mic.stop();
            await window.voiceAPI.stop();
            throw err;
        }
    }

    async function closeSession(fill) {
        Mic.stop();
        fill.style.width = '0%';
        fill.classList.remove('hot');
        try { await window.voiceAPI.stop(); } catch (e) {}
    }

    // ---------- botões novos na tela do microfone ----------
    const entryRow = el('div', 'button-group');
    const btnEnroll = btn('Cadastrar voz');
    const btnTest = btn('Testar voz');
    entryRow.append(btnEnroll, btnTest);
    micToggle.parentElement.after(entryRow);

    // =========================================================
    // TELA: CADASTRAR VOZ (exige a senha mestra)
    // =========================================================
    const E = makeView('Cadastrar voz');
    const eMaster = el('input', 'field');
    eMaster.type = 'password';
    eMaster.placeholder = 'Senha mestra (libera o cadastro)';
    eMaster.autocomplete = 'off';
    const eRow = el('div', 'button-group');
    const eStart = btn('Iniciar');
    eStart.classList.add('primary');
    const eBack = btn('Voltar');
    eRow.append(eStart, eBack);
    const eDelRow = el('div', 'button-group');
    const eDel = btn('Apagar voz cadastrada');
    eDelRow.appendChild(eDel);
    E.stack.append(eMaster, eRow, eDelRow, E.msg);

    let eCount = 0;
    let eRunning = false;
    let eFinishing = false;
    let eKey = null;          // chave do cofre (só na memória, só durante o cadastro)

    function ePrompt() {
        E.boxStyle.textContent = 'Amostra ' + (eCount + 1) + ' de ' + STYLES.length + ' · ' + STYLES[eCount];
        showPhrase(E);
    }

    function eIdle() {
        E.boxStyle.textContent = '';
        E.boxText.textContent = 'Digite a senha mestra e clique em Iniciar';
        setHeard(E, '');
        eMaster.hidden = false;
    }

    async function eRefresh() {
        let st = null;
        try { st = await window.voiceAPI.status(); } catch (e) {}
        E.hint.textContent = st && st.voiceUnlock
            ? 'O desbloqueio por voz está ativado (' + st.samples + ' amostras). Cadastrar de novo substitui a voz anterior.'
            : 'Vou mostrar 8 frases, cada uma num jeito diferente de falar. Só a "impressão digital" da voz é guardada, nunca o áudio. Precisa da senha mestra.';
        eDelRow.hidden = !(st && st.enrolled);
    }

    async function eAbort(message) {
        handler = null;
        eRunning = false;
        eFinishing = false;
        eKey = null;
        await closeSession(E.fill);
        eStart.textContent = 'Iniciar';
        eIdle();
        setMsg(E, message || '');
    }

    async function eFinish() {
        eFinishing = true;
        setMsg(E, 'Salvando...', true);
        await closeSession(E.fill);
        handler = null;
        eRunning = false;
        eStart.textContent = 'Iniciar';

        const key = eKey;
        eKey = null;

        let r;
        try { r = await window.voiceAPI.enrollCommit(key); }
        catch (e) { r = { ok: false, code: 'ERROR', message: (e && e.message) || String(e) }; }

        eFinishing = false;
        eMaster.hidden = false;
        if (r && r.ok) {
            E.boxStyle.textContent = 'Pronto';
            E.boxText.textContent = 'Voz cadastrada';
            setMsg(E, r.count + ' amostras salvas. Consistência: mínima ' + fmt(r.min) + ', média ' + fmt(r.avg) +
                '. Desbloqueio por voz ativado.', true);
        } else {
            eIdle();
            if (r && r.code === 'FEW') setMsg(E, 'Poucas amostras (' + r.count + '). Refaça o cadastro.');
            else if (r && r.code === 'NO_ENCRYPTION') setMsg(E, 'O Windows não liberou a proteção do arquivo (safeStorage). Nada foi salvo.');
            else if (r && r.code === 'NO_KEY') setMsg(E, 'A chave do cofre não chegou ao salvar. Refaça o cadastro.');
            else setMsg(E, 'Não foi possível salvar o cadastro. ' + ((r && r.message) || ''));
        }
        eRefresh();
    }

    function eEvent(msg) {
        if (!eRunning || eFinishing || !msg) return;
        if (msg.type === 'error') { setMsg(E, 'Erro: ' + msg.message); return; }

        // enquanto fala: mostra o texto parcial
        if (msg.type === 'partial') {
            setHeard(E, 'Ouvindo: ' + msg.text);
            return;
        }
        if (msg.type !== 'final' || !msg.speaker) return;

        // frase terminada: mostra o que foi entendido
        setHeard(E, 'Ouvi: ' + (msg.text || '(nada)'));

        const s = msg.speaker;
        if (s.status === 'enrolled') {
            eCount = s.count;
            if (eCount >= STYLES.length) { eFinish(); return; }
            ePrompt();
            setMsg(E, 'Amostra ' + eCount + ' gravada. Próxima!', true);
        } else if (s.status === 'wrongwords') {
            setMsg(E, wrongWordsText(s));
        } else if (s.status === 'short') {
            setMsg(E, 'Frase curta demais. Fale a frase inteira.');
        } else if (s.status === 'nospeech') {
            setMsg(E, 'Não entendi nenhuma palavra. Fale a frase de novo.');
        } else if (s.status === 'error') {
            setMsg(E, 'Erro: ' + s.message);
        }
    }

    eStart.addEventListener('click', async () => {
        if (eRunning) { await eAbort('Cadastro cancelado. Nada foi salvo.'); return; }

        const master = eMaster.value;
        if (!master) { setMsg(E, 'Digite a senha mestra para liberar o cadastro.'); return; }

        eStart.disabled = true;
        setMsg(E, 'Conferindo a senha mestra...', true);
        try {
            if (!(await Vault.exists())) throw new Error('NO_VAULT');
            eKey = await Vault.exportKeyForVoice(master);
        } catch (err) {
            eKey = null;
            eStart.disabled = false;
            setMsg(E, masterErrorText(err));
            return;
        }
        eMaster.value = '';
        eMaster.hidden = true;

        eCount = 0;
        eFinishing = false;
        ePrompt();
        setHeard(E, '');
        setMsg(E, 'Carregando... (na primeira vez demora alguns segundos)');
        handler = eEvent;
        try {
            await openSession('enroll', E.fill);
            eRunning = true;
            eStart.textContent = 'Parar';
            setMsg(E, 'Fale a frase.', true);
        } catch (err) {
            handler = null;
            eKey = null;
            eIdle();
            setMsg(E, (err && err.message) || String(err));
        } finally {
            eStart.disabled = false;
        }
    });

    eBack.addEventListener('click', async () => {
        if (eRunning) await eAbort('');
        eKey = null;
        eMaster.value = '';
        E.section.hidden = true;
        viewVoice.hidden = false;
    });

    eDel.addEventListener('click', async () => {
        const master = eMaster.value;
        if (!master) { setMsg(E, 'Digite a senha mestra para apagar a voz.'); return; }

        setMsg(E, 'Conferindo a senha mestra...', true);
        try {
            await Vault.exportKeyForVoice(master);     // só confere a senha (o resultado é descartado)
        } catch (err) {
            setMsg(E, masterErrorText(err));
            return;
        }

        const ok = await askConfirm('Apagar a voz cadastrada? Você vai precisar cadastrar de novo.', 'Apagar');   // askConfirm vem do app.js
        if (!ok) { setMsg(E, ''); return; }
        eMaster.value = '';
        let r;
        try { r = await window.voiceAPI.deleteVoice(); } catch (e) { r = { ok: false }; }
        setMsg(E, r && r.ok ? 'Voz apagada.' : 'Não foi possível apagar.', !!(r && r.ok));
        eRefresh();
    });

    btnEnroll.addEventListener('click', () => {
        if (Mic.isOn()) { micMsg.textContent = 'Clique em Parar antes de abrir o cadastro.'; return; }
        viewVoice.hidden = true;
        E.section.hidden = false;
        eKey = null;
        eMaster.value = '';
        eIdle();
        setMsg(E, '');
        eRefresh();
    });

    // =========================================================
    // TELA: TESTAR VOZ (para calibrar; não abre o cofre)
    // =========================================================
    const T = makeView('Testar voz');
    const tList = el('div', 'mic-transcript');
    const tSum = el('div', 'mic-device');
    const tRow = el('div', 'button-group');
    const tStart = btn('Iniciar');
    tStart.classList.add('primary');
    const tWhoBtn = btn('Quem fala: EU');
    const tBack = btn('Voltar');
    tRow.append(tStart, tBack);
    const tWhoRow = el('div', 'button-group');
    tWhoRow.appendChild(tWhoBtn);
    T.stack.append(tList, tSum, tRow, tWhoRow, T.msg);

    let tRunning = false;
    let tWho = 'eu';
    let tThr = 0.55;
    let mine = [];
    let others = [];

    function tPrompt() {
        T.boxStyle.textContent = tWho === 'eu' ? 'Fale esta frase (sua voz)' : 'Outra pessoa fala esta frase';
        showPhrase(T);
    }

    function tIdle() {
        T.boxStyle.textContent = '';
        T.boxText.textContent = 'Clique em Iniciar';
        setHeard(T, '');
    }

    function tSummary() {
        tSum.textContent = '';
        const add = t => tSum.appendChild(el('div', '', t));

        if (mine.length) {
            const ok = mine.filter(x => x >= tThr).length;
            const avg = mine.reduce((s, x) => s + x, 0) / mine.length;
            add('Eu: ' + ok + ' de ' + mine.length + ' aceitas (' + Math.round((ok * 100) / mine.length) +
                '%) · mín ' + fmt(Math.min(...mine)) + ' · média ' + fmt(avg));
        }
        if (others.length) {
            const bad = others.filter(x => x >= tThr).length;
            add('Outra pessoa: ' + bad + ' de ' + others.length + ' aceitas (o certo é 0) · máx ' + fmt(Math.max(...others)));
        }
        if (mine.length >= 3 && others.length >= 3) {
            const lo = Math.min(...mine);
            const hi = Math.max(...others);
            add(lo > hi
                ? 'Limite sugerido: ' + fmt((lo + hi) / 2) + ' (atual: ' + fmt(tThr) + ')'
                : 'As duas vozes se sobrepõem: só o limite não separa vocês.');
        }
    }

    // linha de resultado na caixa do teste: pontuação + texto ouvido
    function tAddLine(score, heardText) {
        const line = el('div', 'line');
        const ok = score >= tThr;
        const who = tWho === 'eu' ? 'Eu' : 'Outra pessoa';
        line.appendChild(el('span', ok ? 'ok' : 'bad', who + ': ' + fmt(score) + (ok ? ' · aceita' : ' · recusada')));
        if (heardText) line.appendChild(el('span', 'meta', 'ouvi: ' + heardText));
        tList.appendChild(line);
        tList.scrollTop = tList.scrollHeight;
    }

    // linha de aviso na caixa do teste (frase recusada antes de pontuar)
    function tAddNote(text, heardText) {
        const line = el('div', 'line');
        line.appendChild(el('span', 'bad', text));
        if (heardText) line.appendChild(el('span', 'meta', 'ouvi: ' + heardText));
        tList.appendChild(line);
        tList.scrollTop = tList.scrollHeight;
    }

    function tEvent(msg) {
        if (!tRunning || !msg) return;
        if (msg.type === 'error') { setMsg(T, 'Erro: ' + msg.message); return; }

        // enquanto fala: mostra o texto parcial
        if (msg.type === 'partial') {
            setHeard(T, 'Ouvindo: ' + msg.text);
            return;
        }
        if (msg.type !== 'final' || !msg.speaker) return;

        // frase terminada: mostra o que foi entendido
        setHeard(T, 'Ouvi: ' + (msg.text || '(nada)'));

        const s = msg.speaker;
        if (s.status === 'scored') {
            (tWho === 'eu' ? mine : others).push(s.score);
            tAddLine(s.score, msg.text);
            tSummary();
            tPrompt();
            setMsg(T, '');
        } else if (s.status === 'wrongwords') {
            tAddNote('Palavras diferentes: acertou ' + s.matched + ' de ' + s.total + ' (não contou)', msg.text);
            setMsg(T, wrongWordsText(s));
        } else if (s.status === 'noprint') {
            setMsg(T, 'Nenhuma voz cadastrada. Use "Cadastrar voz" primeiro.');
        } else if (s.status === 'short') {
            tAddNote('Frase curta demais (não contou)', msg.text);
            setMsg(T, 'Frase curta demais. Fale a frase inteira.');
        } else if (s.status === 'nospeech') {
            setMsg(T, 'Não entendi nenhuma palavra. Fale a frase de novo.');
        } else if (s.status === 'error') {
            setMsg(T, 'Erro: ' + s.message);
        }
    }

    async function tStop(message) {
        handler = null;
        tRunning = false;
        await closeSession(T.fill);
        tStart.textContent = 'Iniciar';
        tIdle();
        setMsg(T, message || '');
    }

    tStart.addEventListener('click', async () => {
        if (tRunning) { await tStop(''); return; }

        tStart.disabled = true;
        setHeard(T, '');
        setMsg(T, 'Carregando... (na primeira vez demora alguns segundos)');
        handler = tEvent;
        try {
            await openSession('verify', T.fill);
            tRunning = true;
            tStart.textContent = 'Parar';
            tPrompt();
            setMsg(T, 'Fale a frase.', true);
        } catch (err) {
            handler = null;
            tIdle();
            setMsg(T, (err && err.message) || String(err));
        } finally {
            tStart.disabled = false;
        }
    });

    tWhoBtn.addEventListener('click', () => {
        tWho = tWho === 'eu' ? 'outra' : 'eu';
        tWhoBtn.textContent = tWho === 'eu' ? 'Quem fala: EU' : 'Quem fala: OUTRA PESSOA';
        if (tRunning) tPrompt();
    });

    tBack.addEventListener('click', async () => {
        if (tRunning) await tStop('');
        T.section.hidden = true;
        viewVoice.hidden = false;
    });

    btnTest.addEventListener('click', async () => {
        if (Mic.isOn()) { micMsg.textContent = 'Clique em Parar antes de abrir o teste.'; return; }
        viewVoice.hidden = true;
        T.section.hidden = false;
        mine = [];
        others = [];
        tWho = 'eu';
        tWhoBtn.textContent = 'Quem fala: EU';
        tList.textContent = '';
        tSum.textContent = '';
        tIdle();
        setMsg(T, '');

        let st = null;
        try { st = await window.voiceAPI.status(); } catch (e) {}
        if (st && st.threshold) tThr = st.threshold;
        T.hint.textContent = st && st.enrolled
            ? 'Fale as frases que aparecem. Depois troque para "OUTRA PESSOA" e peça para alguém falar, para ver se o app recusa. Limite atual: ' + fmt(tThr) + '.'
            : 'Nenhuma voz cadastrada ainda. Volte e use "Cadastrar voz" primeiro.';
    });

    // =========================================================
    // TELA: ENTRAR POR VOZ (desbloqueia o cofre)
    // =========================================================
    const U = makeView('Entrar por voz');
    const uRow = el('div', 'button-group');
    const uStart = btn('Iniciar');
    uStart.classList.add('primary');
    const uBack = btn('Voltar');
    uRow.append(uStart, uBack);
    U.stack.append(uRow, U.msg);
    U.hint.textContent = 'Fale a frase que aparecer, do seu jeito normal. São 3 tentativas; depois disso só a senha mestra reabre a voz.';

    let uRunning = false;
    let uBusy = false;

    function uPrompt() {
        U.boxStyle.textContent = 'Fale esta frase';
        showPhrase(U);
    }

    function uIdle() {
        U.boxStyle.textContent = '';
        U.boxText.textContent = 'Clique em Iniciar';
        setHeard(U, '');
    }

    // volta para a tela de bloqueio (senha mestra)
    function goLock(message) {
        U.section.hidden = true;
        ui.viewLock.hidden = false;           // "ui" vem do app.js
        if (message) ui.lockMsg.textContent = message;
        ui.masterInput.focus();
    }

    async function uClose() {
        handler = null;
        uRunning = false;
        await closeSession(U.fill);
        uStart.textContent = 'Iniciar';
    }

    async function uLocked() {
        await uClose();
        uIdle();
        goLock('Voz bloqueada após 3 tentativas. Entre com a senha mestra.');
    }

    function uFail(s, text) {
        if (s.locked) { uLocked(); return; }
        uPrompt();                            // frase nova a cada tentativa errada
        const n = s.attemptsLeft;
        setMsg(U, text + ' Restam ' + n + ' tentativa' + (n === 1 ? '' : 's') + '.');
    }

    async function uSucceed() {
        uRunning = false;                     // ignora eventos que cheguem agora
        setMsg(U, 'Voz reconhecida! Abrindo o cofre...', true);
        await uClose();

        let keyB64 = null;
        try { keyB64 = await window.voiceAPI.takeKey(); } catch (e) {}

        if (!keyB64) {
            uIdle();
            goLock('Voz reconhecida, mas a chave não foi liberada. Entre com a senha mestra.');
            return;
        }

        try {
            await Vault.unlockWithKey(keyB64);
        } catch (e) {
            keyB64 = null;
            uIdle();
            goLock('A voz não conseguiu abrir o cofre (a chave não confere). Entre com a senha mestra e cadastre a voz de novo.');
            return;
        }
        keyB64 = null;

        uIdle();
        setMsg(U, '');
        U.section.hidden = true;
        enterApp();                           // enterApp vem do app.js
    }

    function uEvent(msg) {
        if (!uRunning || !msg) return;
        if (msg.type === 'error') { setMsg(U, 'Erro: ' + msg.message); return; }

        // enquanto fala: mostra o texto parcial
        if (msg.type === 'partial') {
            setHeard(U, 'Ouvindo: ' + msg.text);
            return;
        }
        if (msg.type !== 'final' || !msg.speaker) return;

        setHeard(U, 'Ouvi: ' + (msg.text || '(nada)'));

        const s = msg.speaker;
        if (s.status === 'unlocked') {
            uSucceed();
        } else if (s.status === 'rejected') {
            uFail(s, 'Voz não reconhecida.');
        } else if (s.status === 'wrongwords') {
            uFail(s, 'Palavras diferentes. Fale exatamente a frase mostrada.');
        } else if (s.status === 'locked') {
            uLocked();
        } else if (s.status === 'noprint') {
            uClose().then(() => {
                uIdle();
                goLock('O desbloqueio por voz não está ativado. Entre com a senha mestra.');
            });
        } else if (s.status === 'nospeech') {
            setMsg(U, 'Não entendi nenhuma palavra. Fale a frase de novo.');   // não conta como erro
        } else if (s.status === 'short') {
            setMsg(U, 'Frase curta demais. Fale a frase inteira.');            // não conta como erro
        } else if (s.status === 'nophrase') {
            uPrompt();
        } else if (s.status === 'error') {
            uPrompt();
            setMsg(U, 'Erro: ' + s.message);
        }
    }

    async function uBegin() {
        if (uRunning || uBusy) return;
        uBusy = true;
        uStart.disabled = true;
        try {
            let st = null;
            try { st = await window.voiceAPI.status(); } catch (e) {}

            if (!st || !st.voiceUnlock) {
                setMsg(U, 'O desbloqueio por voz não está ativado. Entre com a senha mestra e cadastre a voz.');
                return;
            }
            if (st.locked) {
                goLock('Voz bloqueada. Entre com a senha mestra.');
                return;
            }

            uPrompt();
            setHeard(U, '');
            setMsg(U, 'Carregando... (na primeira vez demora alguns segundos)');
            handler = uEvent;
            try {
                await openSession('unlock', U.fill);
                uRunning = true;
                uStart.textContent = 'Parar';
                setMsg(U, 'Fale a frase. Tentativas restantes: ' + st.attemptsLeft + '.', true);
            } catch (err) {
                handler = null;
                uIdle();
                setMsg(U, (err && err.message) || String(err));
            }
        } finally {
            uBusy = false;
            uStart.disabled = false;
        }
    }

    uStart.addEventListener('click', async () => {
        if (uRunning) { await uClose(); uIdle(); setMsg(U, ''); return; }
        uBegin();
    });

    uBack.addEventListener('click', async () => {
        if (uRunning) await uClose();
        uIdle();
        setMsg(U, '');
        goLock('');
    });

    // ---------- botão na tela de bloqueio ----------
    const lockVoiceRow = el('div', 'button-group');
    const lockVoiceBtn = btn('🎤 Entrar por voz');
    lockVoiceRow.appendChild(lockVoiceBtn);
    lockVoiceRow.hidden = true;
    document.getElementById('voiceBtn').parentElement.before(lockVoiceRow);

    // só aparece se a voz estiver ativada e o cofre existir
    async function refreshLockVoice() {
        let show = false;
        let locked = false;
        try {
            if (window.voiceAPI && !ui.viewLock.hidden) {
                const st = await window.voiceAPI.status();
                const hasVault = await Vault.exists();
                show = !!(st && st.voiceUnlock && hasVault);
                locked = !!(st && st.locked);
            }
        } catch (e) {
            show = false;
        }
        lockVoiceRow.hidden = !show;
        lockVoiceBtn.disabled = locked;
        lockVoiceBtn.textContent = locked ? '🎤 Voz bloqueada: use a senha mestra' : '🎤 Entrar por voz';
    }

    lockVoiceBtn.addEventListener('click', () => {
        ui.viewLock.hidden = true;
        U.section.hidden = false;
        uIdle();
        setMsg(U, '');
        uBegin();                            // já começa a ouvir
    });

    // atualiza o botão sempre que a tela de bloqueio volta a aparecer
    new MutationObserver(() => { refreshLockVoice(); })
        .observe(ui.viewLock, { attributes: true, attributeFilter: ['hidden'] });
    refreshLockVoice();
})();