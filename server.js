const express = require('express');
const multer = require('multer');
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');

const app = express();
const PORT = process.env.PORT || 3000;

const UPLOAD_DIR = path.join(__dirname, 'uploads');
const PROCESSED_DIR = path.join(__dirname, 'processed');

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
if (!fs.existsSync(PROCESSED_DIR)) fs.mkdirSync(PROCESSED_DIR, { recursive: true });

app.use(express.static(path.join(__dirname, 'public')));
app.use('/files', express.static(PROCESSED_DIR));

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp3';
    cb(null, `${uuidv4()}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 } // até 100MB por áudio
});

// Executa comando FFmpeg / FFprobe de forma assíncrona
function runCmd(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1024 * 1024 * 20 }, (error, stdout, stderr) => {
      if (error) {
        return reject(new Error(stderr || error.message));
      }
      resolve({ stdout, stderr });
    });
  });
}

// Obtém duração exata via ffprobe
async function getAudioDuration(filePath) {
  const { stdout } = await runCmd('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath
  ]);
  const dur = parseFloat(stdout.trim());
  return isNaN(dur) ? 0 : dur;
}

// Endpoint principal: processa 1 áudio por vez no servidor
app.post('/api/process-audio', upload.single('audio'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Nenhum arquivo de áudio enviado.' });
  }

  const inputPath = req.file.path;
  const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  const ext = path.extname(originalName).toLowerCase() || '.mp3';
  const baseName = path.basename(originalName, path.extname(originalName));
  const outFileName = `${uuidv4()}${ext}`;
  const outputPath = path.join(PROCESSED_DIR, outFileName);

  // Parâmetros inteligentes vindos da interface (ou padrões calibrados)
  const thresholdDb = parseFloat(req.body.thresholdDb) || -36; // dB
  const minPauseSec = parseFloat(req.body.minPauseSec) || 0.28; // segundos
  const keepMarginSec = parseFloat(req.body.keepMarginSec) || 0.14; // margem natural por frase

  try {
    const originalDuration = await getAudioDuration(inputPath);

    // 1. Detecta quantos blocos de silêncio/respiração existem usando silencedetect
    const { stderr: detectLogs } = await runCmd('ffmpeg', [
      '-i', inputPath,
      '-af', `silencedetect=noise=${thresholdDb}dB:d=${minPauseSec}`,
      '-f', 'null',
      '-'
    ]);

    const silenceStarts = (detectLogs.match(/silence_start:/g) || []).length;

    // 2. Remove os silêncios e respirações mantendo a margem natural (leave_silence)
    // Aplica filtro highpass leve (80Hz) para limpar ruído grave de respiração antes da detecção
    const filterChain = [
      'highpass=f=80',
      `silenceremove=start_periods=1:start_duration=0.05:start_threshold=${thresholdDb}dB:stop_periods=-1:stop_duration=${minPauseSec}:stop_threshold=${thresholdDb}dB:leave_silence=${keepMarginSec}`
    ].join(',');

    // Configura codec preservando o formato original
    const codecArgs = [];
    if (ext === '.mp3') {
      codecArgs.push('-c:a', 'libmp3lame', '-q:a', '2');
    } else if (ext === '.wav') {
      codecArgs.push('-c:a', 'pcm_s16le');
    } else if (ext === '.ogg' || ext === '.opus') {
      codecArgs.push('-c:a', 'libopus', '-b:a', '128k');
    } else if (ext === '.m4a' || ext === '.aac') {
      codecArgs.push('-c:a', 'aac', '-b:a', '160k');
    } else {
      codecArgs.push('-c:a', 'libmp3lame', '-q:a', '2');
    }

    await runCmd('ffmpeg', [
      '-y',
      '-i', inputPath,
      '-af', filterChain,
      ...codecArgs,
      outputPath
    ]);

    const processedDuration = await getAudioDuration(outputPath);
    const removedDuration = Math.max(0, originalDuration - processedDuration);
    const reductionPercent = originalDuration > 0
      ? ((removedDuration / originalDuration) * 100).toFixed(1)
      : '0.0';

    // Remove o arquivo bruto enviado imediatamente para economizar disco
    fs.unlink(inputPath, () => {});

    res.json({
      success: true,
      fileName: `${baseName}_sem_silencios${ext}`,
      downloadUrl: `/api/download/${outFileName}?name=${encodeURIComponent(`${baseName}_sem_silencios${ext}`)}`,
      previewUrl: `/files/${outFileName}`,
      originalDuration,
      processedDuration,
      removedDuration,
      reductionPercent,
      cutsCount: silenceStarts
    });
  } catch (err) {
    fs.unlink(inputPath, () => {});
    console.error('Erro no processamento FFmpeg:', err);
    res.status(500).json({ error: 'Falha ao processar o áudio no servidor.', details: err.message });
  }
});

// Rota dedicada para download direto com nome original
app.get('/api/download/:file', (req, res) => {
  const safeFile = path.basename(req.params.file);
  const filePath = path.join(PROCESSED_DIR, safeFile);
  const downloadName = req.query.name || safeFile;

  if (!fs.existsSync(filePath)) {
    return res.status(404).send('Arquivo expirado ou não encontrado.');
  }

  res.download(filePath, downloadName);
});

// Limpeza automática a cada 30 minutos de arquivos processados com mais de 1 hora
setInterval(() => {
  const now = Date.now();
  fs.readdir(PROCESSED_DIR, (err, files) => {
    if (err) return;
    files.forEach(file => {
      const p = path.join(PROCESSED_DIR, file);
      fs.stat(p, (err, stats) => {
        if (!err && now - stats.mtimeMs > 60 * 60 * 1000) {
          fs.unlink(p, () => {});
        }
      });
    });
  });
}, 30 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`SmartSilence Server rodando na porta ${PORT}`);
});
