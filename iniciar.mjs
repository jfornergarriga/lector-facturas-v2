import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { access, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { stdin, stdout } from 'node:process';

const raiz = fileURLToPath(new URL('.', import.meta.url));
const require = createRequire(import.meta.url);
const manifiesto = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));

async function instaladas() {
  try {
    for (const [paquete, version] of Object.entries(manifiesto.dependencies)) {
      require.resolve(paquete);
      const ruta = new URL('./node_modules/' + paquete + '/package.json', import.meta.url);
      if (JSON.parse(await readFile(ruta, 'utf8')).version !== version) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function preguntar() {
  const consola = createInterface({ input: stdin, output: stdout });
  try {
    const respuesta = await consola.question('Se necesitan las dependencias de la aplicación. ¿Descargarlas e instalarlas? [s/N] ');
    return /^(s|si|sí)$/i.test(respuesta.trim());
  } finally {
    consola.close();
  }
}

async function instalar() {
  const lock = await access(new URL('./package-lock.json', import.meta.url)).then(() => true, () => false);
  const argumentos = [lock ? 'ci' : 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  let programa = 'npm';
  let args = argumentos;
  if (process.env.LECTOR_NPM_CLI) {
    programa = process.execPath;
    args = [process.env.LECTOR_NPM_CLI, ...argumentos];
  } else if (process.platform === 'win32') {
    programa = process.env.ComSpec || 'cmd.exe';
    args = ['/d', '/c', 'npm', ...argumentos];
  }
  await new Promise((resolve, reject) => {
    const npm = spawn(programa, args, { cwd: raiz, stdio: 'inherit' });
    npm.once('error', reject);
    npm.once('exit', codigo => {
      if (codigo === 0) resolve();
      else reject(new Error('npm no pudo completar la instalación. Comprueba tu conexión e inténtalo de nuevo.'));
    });
  });
}

async function iniciar() {
  if (Number(process.versions.node.split('.')[0]) < 22) {
    throw new Error('Usa el iniciador del sistema o instala Node.js 22 o posterior.');
  }
  if (!await instaladas()) {
    if (process.env.LECTOR_INSTALAR_DEPS !== '1' && !await preguntar()) {
      console.log('Instalación cancelada.');
      return;
    }
    await instalar();
    if (!await instaladas()) throw new Error('Faltan dependencias después de la instalación.');
  }
  process.env.LECTOR_ABRIR_NAVEGADOR = '1';
  await import('./server.mjs');
}

try {
  await iniciar();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
