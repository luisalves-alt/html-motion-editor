#!/usr/bin/env node
/**
 * export-mp4.js — converte HTML de motion para MP4
 *
 * Uso:
 *   node export-mp4.js <arquivo.html> [opções]
 *
 * Opções:
 *   --duration <s>    Duração total do vídeo em segundos  (padrão: 5)
 *   --fps <n>         Frames por segundo                  (padrão: 30)
 *   --output <file>   Caminho de saída                    (padrão: mesmo nome do .html)
 *   --quality <n>     Qualidade CRF 0-51, menor = melhor  (padrão: 18)
 */

import puppeteer    from 'puppeteer';
import ffmpegStatic from 'ffmpeg-static';
import { spawn }    from 'child_process';
import { mkdirSync, rmSync, existsSync } from 'fs';
import { resolve, basename, join }       from 'path';
import { tmpdir }   from 'os';

// ── CLI ────────────────────────────────────────────────────────────────────
const args = process.argv.slice(2);

if (!args.length || args[0] === '--help') {
  console.log(`
  Uso: node export-mp4.js <arquivo.html> [opções]

  Opções:
    --duration <s>    Duração em segundos   (padrão: 5)
    --fps <n>         Frames por segundo    (padrão: 30)
    --output <file>   Arquivo de saída      (padrão: <input>.mp4)
    --quality <n>     Qualidade CRF 0-51   (padrão: 18)

  Exemplos:
    node export-mp4.js motion-evento-fade-up.html
    node export-mp4.js motion-evento-fade-up.html --duration 7 --output saida.mp4
  `);
  process.exit(0);
}

function getArg(flag, def) {
  const i = args.indexOf(flag);
  return i !== -1 ? args[i + 1] : def;
}

const htmlFile   = args[0];
const duration   = parseFloat(getArg('--duration', '5'));
const fps        = parseInt(getArg('--fps', '30'), 10);
const quality    = getArg('--quality', '18');
const outputArg  = getArg('--output', null);
const inputAbs   = resolve(htmlFile);

if (!existsSync(inputAbs)) {
  console.error(`\n  Arquivo não encontrado: ${inputAbs}\n`);
  process.exit(1);
}

const outputFile = outputArg
  ? resolve(outputArg)
  : inputAbs.replace(/\.html?$/i, '') + '.mp4';

const totalFrames = Math.ceil(fps * duration);

// ── Diretório temporário de frames ─────────────────────────────────────────
const framesDir = join(tmpdir(), `motion-export-${Date.now()}`);
mkdirSync(framesDir, { recursive: true });

// ── FFmpeg ─────────────────────────────────────────────────────────────────
function runFFmpeg(ffArgs) {
  return new Promise((res, rej) => {
    const proc = spawn(ffmpegStatic, ffArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    let errOut = '';
    proc.stderr.on('data', d => (errOut += d.toString()));
    proc.on('close', code =>
      code === 0 ? res() : rej(new Error(`ffmpeg saiu com código ${code}\n${errOut}`))
    );
  });
}

// ── Barra de progresso ─────────────────────────────────────────────────────
function progress(label, current, total) {
  const pct    = Math.round((current / total) * 100);
  const filled = Math.floor(pct / 5);
  const bar    = '█'.repeat(filled) + '░'.repeat(20 - filled);
  process.stdout.write(`\r  ${label} [${bar}] ${pct}% (${current}/${total})`);
}

// ── Principal ──────────────────────────────────────────────────────────────
async function main() {
  console.log(`
  motion-templates — export MP4
  ──────────────────────────────────────
  Input    : ${basename(inputAbs)}
  Output   : ${basename(outputFile)}
  Duração  : ${duration}s  ·  ${fps} fps  =  ${totalFrames} frames
  Qualidade: CRF ${quality}
  ──────────────────────────────────────
`);

  // Lançar browser headless
  const browser = await puppeteer.launch({
    headless: true,
    defaultViewport: { width: 1920, height: 1080 },
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-web-security',
      '--allow-file-access-from-files',
      '--force-device-scale-factor=1',
    ],
  });

  const page = await browser.newPage();
  page.on('console', () => {});
  page.on('pageerror', () => {});

  // Carregar página
  process.stdout.write('  Carregando página...');
  try {
    await page.goto(`file://${inputAbs}`, { waitUntil: 'load', timeout: 30_000 });
  } catch {
    // Se networkidle falhar (sem internet para Google Fonts), continua mesmo assim
    await page.goto(`file://${inputAbs}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  }

  // Aguardar fontes e primeiro render
  await page.evaluate(() => document.fonts.ready);
  await new Promise(r => setTimeout(r, 200));
  console.log(' pronto\n');

  // ── Capturar frames (CSS animation scrubbing) ────────────────────────────
  const t0 = Date.now();

  for (let i = 0; i < totalFrames; i++) {
    const timeMs = (i / fps) * 1000;

    // Posicionar todas as animações CSS no instante exato
    await page.evaluate((ms) => {
      document.getAnimations().forEach(a => {
        try { a.pause(); a.currentTime = ms; } catch (_) {}
      });
    }, timeMs);

    // Esperar dois frames de render para garantir a pintura
    await page.evaluate(() =>
      new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    );

    // Screenshot JPEG (mais rápido que PNG para este volume)
    const framePath = join(framesDir, `frame${String(i).padStart(5, '0')}.jpg`);
    await page.screenshot({ path: framePath, type: 'jpeg', quality: 95 });

    progress('Capturando frames', i + 1, totalFrames);
  }

  const captureTime = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n  Captura concluída em ${captureTime}s\n`);

  await browser.close();

  // ── Encodar MP4 com ffmpeg-static ────────────────────────────────────────
  console.log('  Encodando MP4...');
  const te = Date.now();

  await runFFmpeg([
    '-framerate', String(fps),
    '-i',         join(framesDir, 'frame%05d.jpg'),
    '-c:v',       'libx264',
    '-preset',    'medium',
    '-crf',       String(quality),
    '-pix_fmt',   'yuv420p',
    '-movflags',  '+faststart',
    '-y',
    outputFile,
  ]);

  const encTime = ((Date.now() - te) / 1000).toFixed(1);
  console.log(`  Encoding concluído em ${encTime}s`);

  // Limpar frames temporários
  rmSync(framesDir, { recursive: true, force: true });

  console.log(`\n  ✓ MP4 exportado: ${outputFile}\n`);
}

main().catch(err => {
  console.error('\n  Erro:', err.message);
  try { rmSync(framesDir, { recursive: true, force: true }); } catch (_) {}
  process.exit(1);
});
