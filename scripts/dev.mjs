// Локальная разработка: API с автоперезапуском + (если рядом лежит ./frontend) Vite с hot reload.
// На сервере без фронта запускается только API. Без внешних зависимостей.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const procs = [];
function run(name, color, cmd, args, opts = {}) {
  const p = spawn(cmd, args, { stdio: ['inherit', 'pipe', 'pipe'], shell: process.platform === 'win32', ...opts });
  const tag = `\x1b[${color}m[${name}]\x1b[0m `;
  const pipe = (s) => (d) => s.write(String(d).replace(/^(?=.)/gm, tag));
  p.stdout.on('data', pipe(process.stdout));
  p.stderr.on('data', pipe(process.stderr));
  p.on('exit', (code) => {
    console.log(`${tag}завершён (код ${code})`);
    procs.forEach((x) => x !== p && x.kill());
    process.exit(code ?? 0);
  });
  procs.push(p);
}

run('api', '35', process.execPath, ['--watch', 'server/server.js'], { shell: false });
if (fs.existsSync('frontend/package.json')) run('web', '36', 'npm', ['--prefix', 'frontend', 'run', 'dev']);
else console.log('Папка frontend не найдена — запущен только API (фронтенд: github.com/avazovjasur/anime-front)');

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { procs.forEach((p) => p.kill()); process.exit(0); });
