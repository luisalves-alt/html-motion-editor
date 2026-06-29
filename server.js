#!/usr/bin/env node
/**
 * server.js — servidor local do Motion Templates
 *
 * Uso: npm start
 * Depois abra: http://localhost:3000
 */

import http        from 'http';
import { readFileSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath }  from 'url';
import { tmpdir }  from 'os';
import { spawn }   from 'child_process';
import puppeteer   from 'puppeteer';
import ffmpegStatic from 'ffmpeg-static';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = 3737;

// Jobs ativos
const jobs = new Map();

const CORS = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

// ── Helpers ────────────────────────────────────────────────────────────────
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end',  () => resolve(Buffer.concat(chunks).toString()));
    req.on('error', reject);
  });
}

function sse(clients, payload) {
  const line = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of [...clients]) {
    try { res.write(line); } catch (_) {}
  }
}

function closeSSE(clients) {
  for (const res of [...clients]) {
    try { res.end(); } catch (_) {}
  }
  clients.length = 0;
}

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegStatic, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    proc.stderr.on('data', d => (stderr += d));
    proc.on('close', code =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg (${code}):\n${stderr.slice(-400)}`))
    );
  });
}

// ── Export job ─────────────────────────────────────────────────────────────
async function processJob(job, { html, duration, fps, quality, width = 1920, height = 1080 }) {
  const dir = join(tmpdir(), `mtn-${job.id}`);
  mkdirSync(dir, { recursive: true });

  const htmlPath = join(dir, 'animation.html');
  writeFileSync(htmlPath, html, 'utf-8');

  sse(job.clients, { type: 'loading', msg: 'Carregando página...' });

  const browser = await puppeteer.launch({
    headless: true,
    defaultViewport: { width, height },
    args: [
      '--no-sandbox', '--disable-setuid-sandbox',
      '--disable-web-security', '--allow-file-access-from-files',
      '--force-device-scale-factor=1',
    ],
  });

  try {
    const page = await browser.newPage();
    page.on('console', () => {});
    page.on('pageerror', () => {});

    try {
      await page.goto(`file://${htmlPath}`, { waitUntil: 'load', timeout: 20_000 });
    } catch {
      await page.goto(`file://${htmlPath}`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
    }

    await page.evaluate(() => document.fonts.ready);
    await new Promise(r => setTimeout(r, 200));

    const total = Math.ceil(fps * duration);
    sse(job.clients, { type: 'capturing', pct: 0, frame: 0, total });

    for (let i = 0; i < total; i++) {
      const ms = (i / fps) * 1000;
      await page.evaluate(ms => {
        document.getAnimations().forEach(a => {
          try { a.pause(); a.currentTime = ms; } catch (_) {}
        });
      }, ms);
      await page.evaluate(() =>
        new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      );
      await page.screenshot({
        path: join(dir, `f${String(i).padStart(5, '0')}.jpg`),
        type: 'jpeg', quality: 95,
      });

      if (i % 5 === 0 || i === total - 1) {
        sse(job.clients, {
          type: 'capturing',
          pct: Math.round(((i + 1) / total) * 100),
          frame: i + 1, total,
        });
      }
    }
  } finally {
    await browser.close();
  }

  sse(job.clients, { type: 'encoding', msg: 'Encodando MP4...' });

  const out = join(dir, 'out.mp4');
  await runFFmpeg([
    '-framerate', String(fps),
    '-i',    join(dir, 'f%05d.jpg'),
    '-c:v',  'libx264', '-preset', 'medium',
    '-crf',  String(quality),
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-y', out,
  ]);

  job.mp4    = readFileSync(out);
  job.status = 'done';
  rmSync(dir, { recursive: true, force: true });

  sse(job.clients, { type: 'done', jobId: job.id });
  closeSSE(job.clients);

  // Limpar job após 10 min
  setTimeout(() => jobs.delete(job.id), 10 * 60 * 1000);
}

// ── HTTP server ────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  const url = req.url.split('?')[0];

  // ── Serve editor ──────────────────────────────────────────────────────
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    try {
      const html = readFileSync(join(__dirname, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch {
      res.writeHead(404);
      return res.end('index.html não encontrado');
    }
  }

  // ── Health check ──────────────────────────────────────────────────────
  if (req.method === 'GET' && url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS });
    return res.end(JSON.stringify({ ok: true }));
  }

  // ── Iniciar export ────────────────────────────────────────────────────
  if (req.method === 'POST' && url === '/export') {
    try {
      const params = JSON.parse(await readBody(req));
      if (!params.html) throw new Error('HTML não enviado');

      const jobId = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
      const job = {
        id: jobId, status: 'running',
        clients: [], mp4: null,
        filename: params.filename || 'motion.mp4',
      };
      jobs.set(jobId, job);

      processJob(job, params).catch(err => {
        job.status = 'error';
        sse(job.clients, { type: 'error', msg: err.message });
        closeSSE(job.clients);
      });

      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS });
      return res.end(JSON.stringify({ jobId }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json', ...CORS });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // ── SSE progresso ─────────────────────────────────────────────────────
  if (req.method === 'GET' && url.startsWith('/progress/')) {
    const jobId = url.slice('/progress/'.length);
    const job   = jobs.get(jobId);
    if (!job) { res.writeHead(404, CORS); return res.end(); }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
      ...CORS,
    });
    res.flushHeaders?.();

    if (job.status === 'done') {
      sse([res], { type: 'done', jobId: job.id });
      return res.end();
    }
    if (job.status === 'error') {
      sse([res], { type: 'error', msg: 'Export falhou' });
      return res.end();
    }

    job.clients.push(res);
    req.on('close', () => {
      job.clients = job.clients.filter(c => c !== res);
    });
    return;
  }

  // ── Download MP4 ──────────────────────────────────────────────────────
  if (req.method === 'GET' && url.startsWith('/download/')) {
    const jobId = url.slice('/download/'.length);
    const job   = jobs.get(jobId);
    if (!job || job.status !== 'done' || !job.mp4) {
      res.writeHead(404, CORS);
      return res.end('Job não encontrado ou ainda processando');
    }
    res.writeHead(200, {
      'Content-Type':        'video/mp4',
      'Content-Disposition': `attachment; filename="${job.filename}"`,
      'Content-Length':      job.mp4.length,
      ...CORS,
    });
    return res.end(job.mp4);
  }

  res.writeHead(404, CORS);
  res.end();
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ✗ Porta ${PORT} já em uso — servidor já está rodando.\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, () => {
  console.log(`\n  ✓ motion-templates — servidor iniciado`);
  console.log(`  Abra no browser → http://localhost:${PORT}\n`);
});
