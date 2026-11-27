# 🔐 Luminous Vault

Gerador e **cofre de senhas local** para Windows, com criptografia forte, visual luminoso e **desbloqueio opcional por voz**. Gere senhas fortes, guarde cada uma com título, site e usuário, e abra tudo com uma única senha mestra. Nada sai do seu computador.

<p align="center">
  <img src="docs/bloqueio.png" width="220" alt="Tela de bloqueio com entrada por voz">
  <img src="docs/voz.png" width="220" alt="Entrar por voz">
  <img src="docs/gerador.png" width="220" alt="Gerador de senhas">
  <img src="docs/cofre.png" width="220" alt="Cofre">
</p>

## ✨ Funcionalidades

- **Gerador** com tamanho de 8 a 32 caracteres, maiúsculas, minúsculas, números e símbolos, e indicador de força
- **Cofre** para salvar, editar e apagar senhas (título, site/origem, usuário e senha)
- **Senha mestra**: o app sempre abre com ela, e ela continua sendo o acesso principal
- **Desbloqueio por voz (opcional)**: o app mostra uma frase aleatória de 5 palavras e abre o cofre se as palavras e a voz conferem
- **Bloqueio automático** após 5 minutos sem uso e botão para bloquear na hora
- **Área de transferência limpa** 20 segundos depois de copiar uma senha
- **Backup**: exporta e importa o cofre (o arquivo continua criptografado)
- **Funciona offline** e abre como um aplicativo normal do Windows (a única exceção é a fonte da interface, que vem da internet; sem conexão o app usa uma fonte do sistema)

## 🎤 Desbloqueio por voz

Tudo roda **localmente**: nenhum áudio é gravado, salvo ou enviado para a internet.

**Como funciona**

1. **Cadastro** (exige a senha mestra): você fala 8 frases, cada uma em um jeito diferente de falar. Só a "impressão digital" da voz é guardada, nunca o áudio.
2. **Entrada**: o app mostra uma frase aleatória de 5 palavras. Ele confere (a) se as palavras ditas batem e (b) se a voz é a cadastrada. Como a frase muda a cada tentativa, um áudio antigo seu não serve.
3. **3 tentativas erradas bloqueiam a voz** até você entrar com a senha mestra.
4. Criar um cofre novo ou importar um backup **apaga a voz cadastrada**, e é preciso cadastrar de novo.

**Tecnologias de voz** (todas offline, via [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx))

| Função | Modelo |
|---|---|
| Fala para texto | Parakeet TDT 0.6b v3 (int8, inclui português) |
| Detecção de fala | Silero VAD |
| Impressão digital da voz | 3D-Speaker CAM++ (chinês + inglês) |

### Modelos de voz (não vêm no instalador)

Os modelos somam cerca de **700 MB** e ficam na pasta `luminous-modelos`, dentro da sua pasta de usuário (`C:\Users\SEU_USUARIO\luminous-modelos`). Sem eles, o gerador e o cofre funcionam normalmente, só o desbloqueio por voz fica indisponível.

No PowerShell:

```powershell
$dir = "$HOME\luminous-modelos"
New-Item -ItemType Directory -Force $dir | Out-Null

# 1) Reconhecimento de fala (Parakeet)
curl.exe -L -o "$dir\parakeet.tar.bz2" "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2"
tar -xvf "$dir\parakeet.tar.bz2" -C $dir
Remove-Item "$dir\parakeet.tar.bz2"

# 2) Detecção de fala (Silero VAD)
curl.exe -L -o "$dir\silero_vad.onnx" "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx"

# 3) Impressão digital da voz (CAM++)
curl.exe -L -o "$dir\3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx" "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
```

Confira que a pasta tem `silero_vad.onnx`, o arquivo `3dspeaker_...onnx` e a pasta `sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8` (com `encoder.int8.onnx`, `decoder.int8.onnx`, `joiner.int8.onnx` e `tokens.txt`). O `encoder.int8.onnx` deve ter 652.282.294 bytes; se vier menor, o download ficou truncado e deve ser refeito.

> O "recongition" escrito errado na URL do modelo de voz é o nome real do release do sherpa-onnx.

## 🛡️ Segurança

| Item | Como funciona |
|---|---|
| Senha mestra | Nunca é salva em lugar nenhum |
| Derivação da chave | PBKDF2-SHA256 com 600.000 iterações e salt aleatório |
| Criptografia | AES-256-GCM (esconde os dados e detecta alterações no arquivo) |
| Aleatoriedade | `crypto.getRandomValues` (gerador criptográfico), com sorteio sem viés |
| Armazenamento | Arquivo criptografado em `%APPDATA%\luminous-vault\cofre.json` |
| Voz cadastrada | Só a impressão digital (vetores numéricos), protegida pelo Windows (DPAPI, via `safeStorage` do Electron). Nenhum áudio é guardado |
| Chave para o desbloqueio por voz | Ao ativar a voz, a chave do cofre é guardada protegida pelo Windows e só é entregue depois de a voz ser aprovada, uma vez por aprovação, em até 15 segundos |
| Janela do app | `contextIsolation`, `sandbox`, sem Node na interface e política CSP restrita |
| Permissões | Só microfone e escrita na área de transferência; câmera e o resto ficam negados |

> ⚠️ **Se você esquecer a senha mestra, não há como recuperar o cofre.** Faça backups com o botão **Exportar**.

### Limites do desbloqueio por voz (leia antes de ativar)

- A voz **não substitui** a senha mestra: é uma segunda porta mais prática e menos forte. Ao ativar, a chave do cofre passa a existir protegida pelo Windows, então **quem estiver logado na sua conta do Windows tem mais chance de abrir o cofre** do que apenas com a senha mestra.
- Uma **voz clonada ou gravada em tempo real** pode enganar a verificação de voz. A frase aleatória reduz o risco de reutilizar um áudio antigo, mas não elimina ataques de clonagem.
- O **limite de aceitação da voz é provisório**: foi ajustado com poucos testes (a sua voz e a de uma outra pessoa). O modelo de voz usado não foi treinado especificamente para o português.
- Quanto mais variada for a sua voz no cadastro, mais larga fica a faixa de aceitação.

Este é um projeto de estudo e portfólio e **não passou por auditoria de segurança**. Para senhas críticas (banco, e-mail principal), prefira ferramentas auditadas como KeePassXC ou Bitwarden.

## 🧰 Tecnologias

HTML, CSS e JavaScript puro, Web Crypto API e Electron (com electron-builder para gerar o instalador). Voz: sherpa-onnx (`sherpa-onnx-node`) com os modelos listados acima.

## 🚀 Como usar

### Opção 1: instalar o aplicativo

1. Abra a aba **Releases** deste repositório.
2. Baixe o arquivo `Luminous Vault Setup X.Y.Z.exe` da versão mais recente e execute.
3. Se o Windows mostrar o aviso do SmartScreen, clique em **Mais informações > Executar assim mesmo** (o app não tem assinatura digital paga).
4. Pesquise **Luminous Vault** no menu Iniciar.
5. Para usar o desbloqueio por voz, baixe os modelos (seção acima) e depois vá em **🎤 Testar microfone > Cadastrar voz**.

### Opção 2: rodar pelo código

Pré-requisito: [Node.js](https://nodejs.org/) (versão LTS).

```bash
git clone https://github.com/PaNiiCz/gerador_de_senhas.git
cd gerador_de_senhas
npm install
npm start
```

### Gerar o instalador

```bash
npm run dist
```

O instalador será criado na pasta `dist/`. Os modelos de voz **não** entram no instalador.

## 📁 Estrutura

```
gerador_de_senhas/
├── index.html         # Interface (bloqueio, gerador, cofre e telas de voz)
├── css/style.css      # Estilos
├── js/
│   ├── vault.js       # Criptografia e armazenamento do cofre
│   ├── script.js      # Gerador de senhas
│   ├── app.js         # Telas, bloqueio automático e backup
│   └── voice.js       # Microfone, cadastro, teste e entrada por voz
├── main.js            # Processo principal do Electron
├── preload.js         # Ponte segura entre o app, o cofre e a voz
├── voice-engine.js    # Motor de voz: fala, verificação de voz e tentativas
├── docs/              # Imagens do README
└── package.json
```

## 🗺️ Próximos passos

- [ ] Ícone próprio do aplicativo
- [ ] Busca dentro do cofre
- [ ] Argon2id no lugar do PBKDF2
- [ ] Alterar a senha mestra
- [ ] Calibrar o limite da voz com mais pessoas e avaliar um modelo de voz melhor para o português
- [ ] Baixar os modelos de voz no primeiro uso, de dentro do app
- [ ] Conferir a ordem das palavras da frase falada
- [ ] Trocar `ScriptProcessor` por `AudioWorklet`
- [ ] Embutir a fonte da interface (hoje vem da internet)

## 📄 Licença

Distribuído sob a licença ISC.