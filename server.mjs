import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import AdmZip from 'adm-zip';
import { abrirCliente, ErrorFactura, extraerFacturas, formatos, validarFactura } from './facturas.mjs';

const raiz = path.dirname(fileURLToPath(import.meta.url));
const datos = path.join(raiz, '.datos');
const maxArchivo = 50_000_000;
const sesiones = new Map();
const idSesion = /^[a-f0-9]{64}$/;
const host = process.env.HOST || '127.0.0.1';
const puerto = Number(process.env.PORT ?? 3000);
const origenPublico = process.env.PUBLIC_ORIGIN ? new URL(process.env.PUBLIC_ORIGIN).origin : null;
const hostsLocales = /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

class ErrorHttp extends Error {
  constructor(status, mensaje) {
    super(mensaje);
    this.status = status;
  }
}

await mkdir(datos, { recursive: true, mode: 0o700 });
const html = await readFile(path.join(raiz, 'index.html'));

function enviar(res, status, cuerpo) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(cuerpo));
}

async function leerJson(req, max = 1024 * 1024) {
  const partes = [];
  let bytes = 0;
  for await (const parte of req.iterator({ destroyOnReturn: false })) {
    bytes += parte.length;
    if (bytes > max) throw new ErrorHttp(413, 'La solicitud supera el tamaño permitido.');
    partes.push(parte);
  }
  try {
    return JSON.parse(Buffer.concat(partes).toString('utf8'));
  } catch {
    throw new ErrorHttp(400, 'La solicitud contiene datos inválidos.');
  }
}

function enOrden(sesion, fn) {
  const tarea = sesion.cola.then(fn);
  sesion.cola = tarea.catch(() => {});
  return tarea;
}

async function iniciar(req, res, origen) {
  let id = req.headers.cookie?.match(/(?:^|;\s*)lector_sesion=([^;]+)/)?.[1];
  if (!idSesion.test(id ?? '') || !await existe(path.join(datos, id))) id = randomBytes(32).toString('hex');
  let sesion = sesiones.get(id);
  if (!sesion) {
    const carpeta = path.join(datos, id);
    sesion = { carpeta, cola: Promise.resolve() };
    sesiones.set(id, sesion);
  }

  return enOrden(sesion, async () => {
    sesion.tanda?.abortador.abort();
    sesion.tanda = null;
    sesion.lectura = randomUUID();
    sesion.facturas = new Map();
    sesion.tiempos = [];
    sesion.entrada = path.join(sesion.carpeta, 'Facturas');
    sesion.salida = path.join(sesion.carpeta, 'salida');
    await mkdir(sesion.entrada, { recursive: true, mode: 0o700 });
    for (const nombre of await readdir(sesion.carpeta)) {
      if (nombre === 'salida' || /^salida-(?:nueva|anterior)-[a-f0-9-]{36}$/.test(nombre)) {
        await rm(path.join(sesion.carpeta, nombre), { recursive: true, force: true });
      }
    }
    const segura = origen.startsWith('https:') ? '; Secure' : '';
    res.setHeader('Set-Cookie', 'lector_sesion=' + id + '; Path=/; Max-Age=2592000; HttpOnly; SameSite=Strict' + segura);
    enviar(res, 200, { lectura: sesion.lectura, claveGuardada: Boolean(await leerClave(sesion)) });
  });
}

async function existe(ruta) {
  try {
    await access(ruta);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function leerClave(sesion) {
  try {
    const env = await readFile(path.join(sesion.carpeta, '.env'), 'utf8');
    return env.match(/^API_KEY=([^\r\n]+)/m)?.[1] ?? '';
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

async function escribirAtomico(ruta, contenido) {
  const temporal = ruta + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporal, contenido, { mode: 0o600, flag: 'wx' });
    await rename(temporal, ruta);
  } finally {
    await rm(temporal, { force: true });
  }
}

function exigirLectura(sesion, lectura) {
  if (!sesion || sesion.lectura !== lectura) {
    throw new ErrorHttp(409, 'Esta sesión se ha reiniciado. Recarga la página para volver a importar el lote.');
  }
}

function exigirTanda(sesion, id, etapa) {
  if (sesion.tanda?.id !== id || sesion.tanda.etapa !== etapa) {
    throw new ErrorHttp(409, 'Esta tanda ya no está disponible. Vuelve a seleccionar las facturas.');
  }
  return sesion.tanda;
}

function nombreDeArchivo(nombre) {
  const base = (nombre ?? '').split(/[\\/]/).pop().replace(/[<>:"|?*\x00-\x1f]/g, '_').trim();
  const extension = path.extname(base).slice(1).toLowerCase();
  if (!Object.hasOwn(formatos, extension)) throw new ErrorHttp(415, 'El formato del documento no es compatible.');
  const raizNombre = path.parse(base).name.slice(0, 100).replace(/[. ]+$/, '') || 'factura';
  const reservado = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(raizNombre);
  return { nombre: base.length > 105 ? raizNombre + '.' + extension : base,
    extension, raizNombre: reservado ? '_' + raizNombre : raizNombre };
}

async function recibirArchivo(req, destino, max) {
  if (Number(req.headers['content-length']) > max) throw new ErrorHttp(413, 'El archivo supera el tamaño permitido.');
  const temporal = destino + '.' + randomUUID() + '.tmp';
  let longitud = 0;
  try {
    const control = new Transform({
      transform(chunk, encoding, callback) {
        longitud += chunk.length;
        if (longitud > max) callback(new ErrorHttp(413, 'El archivo supera el tamaño permitido.'));
        else callback(null, chunk);
      }
    });
    await pipeline(req, control, createWriteStream(temporal, { mode: 0o600, flags: 'wx' }));
    if (!longitud) throw new ErrorHttp(400, 'El archivo está vacío.');
    await rename(temporal, destino);
  } finally {
    await rm(temporal, { force: true });
  }
}

async function guardarDocumento(req, sesion, tanda, id, variante, nombre) {
  let documento = tanda.documentos.get(id);
  if (variante === 'original' && !documento) {
    documento = { id: randomUUID(), ...nombreDeArchivo(nombre), estado: 'pendiente', segundos: 0, lecturas: [] };
  }
  if (!documento) throw new ErrorHttp(404, 'Primero debes importar el archivo original.');
  if (documento[variante]) throw new ErrorHttp(409, 'El archivo ya está en la tanda.');
  if (variante === 'ligera' && documento.extension === 'pdf'
      || variante === 'alta' && documento.extension !== 'svg') {
    throw new ErrorHttp(400, 'La variante no corresponde al formato de la factura.');
  }
  const carpeta = path.join(sesion.entrada, documento.id);
  await mkdir(carpeta, { recursive: true, mode: 0o700 });
  const ext = variante === 'original' ? documento.extension : variante === 'ligera' ? 'jpg' : 'png';
  const destino = path.join(carpeta, variante + '.' + ext);
  await recibirArchivo(req, destino, maxArchivo);
  documento[variante] = destino;
  tanda.documentos.set(id, documento);
}

function nombreJson(base, extension, usados) {
  const ext = extension.toUpperCase();
  let nombre = base + '.json';
  if (usados.has(nombre.toLowerCase())) nombre = base + '_' + ext + '.json';
  for (let numero = 1; usados.has(nombre.toLowerCase()); numero++) {
    nombre = base + '_' + ext + '_' + String(numero).padStart(3, '0') + '.json';
  }
  usados.add(nombre.toLowerCase());
  return nombre;
}

const segundos = ms => (ms / 1000).toFixed(3);

function celdaCsv(valor) {
  const seguro = /^[\s]*[=+\-@\t\r]/.test(valor) ? "'" + valor : valor;
  return '"' + seguro.replace(/"/g, '""') + '"';
}

async function publicarSalida(sesion, tanda, totalTanda) {
  const nueva = path.join(sesion.carpeta, 'salida-nueva-' + tanda.id);
  const anterior = path.join(sesion.carpeta, 'salida-anterior-' + tanda.id);
  const actuales = tanda.modo === 'anadir' ? new Map(sesion.facturas) : new Map();
  const tiempos = tanda.modo === 'anadir' ? [...sesion.tiempos] : [];
  const usados = new Set([...actuales.values()].filter(item => item.json).map(item => item.json.toLowerCase()));
  await mkdir(nueva, { mode: 0o700 });
  let publicada = false;
  try {
    if (tanda.modo === 'anadir' && await existe(sesion.salida)) {
      await cp(sesion.salida, nueva, { recursive: true, force: false });
    }
    for (const documento of tanda.documentos.values()) {
      const lecturas = documento.lecturas.length ? documento.lecturas : [{ factura: null, motivo: documento.motivo }];
      const varias = lecturas.length > 1;
      let archivoTiempo = documento.nombre;
      for (const [indice, lectura] of lecturas.entries()) {
        const parte = varias ? 'P' + String(indice % 100).padStart(2, '0') : null;
        const base = parte ? documento.raizNombre + '_' + parte : documento.raizNombre;
        const resultado = {
          id: varias ? randomUUID() : documento.id,
          documento, parte, posicion: indice + 1, totalFacturas: lecturas.length,
          factura: lectura.factura, motivo: lectura.motivo, subtotalAsumido: lectura.subtotalAsumido
        };
        if (resultado.factura) {
          resultado.json = nombreJson(base, documento.extension, usados);
          await writeFile(path.join(nueva, resultado.json), JSON.stringify(resultado.factura, null, 2) + '\n', { mode: 0o600 });
          if (!varias) archivoTiempo = resultado.json;
        }
        actuales.set(resultado.id, resultado);
      }
      tiempos.push([archivoTiempo, segundos(documento.segundos)]);
    }
    tiempos.push(['TOTAL_TANDA', segundos(totalTanda)]);
    const csv = ['archivo,segundo', ...tiempos.map(([nombre, tiempo]) => celdaCsv(nombre) + ',' + tiempo)].join('\r\n') + '\r\n';
    await writeFile(path.join(nueva, 'timing.csv'), csv, { mode: 0o600 });
    const habiaSalida = await existe(sesion.salida);
    if (habiaSalida) await rename(sesion.salida, anterior);
    try {
      await rename(nueva, sesion.salida);
    } catch (error) {
      if (habiaSalida) await rename(anterior, sesion.salida);
      throw error;
    }
    publicada = true;
    sesion.facturas = actuales;
    sesion.tiempos = tiempos;
  } finally {
    await rm(nueva, { recursive: true, force: true }).catch(() => {});
    if (publicada) await rm(anterior, { recursive: true, force: true }).catch(() => {});
  }
}

async function procesarTanda(sesion, tanda, clave, lectura) {
  const lista = [...tanda.documentos.values()];
  const signal = tanda.abortador.signal;
  const inicio = performance.now();
  let cliente;
  async function procesar(documento, detail) {
    signal.throwIfAborted();
    const comienzo = performance.now();
    documento.estado = detail === 'low' ? 'leyendo' : 'reintentando';
    try {
      const lecturas = await extraerFacturas(cliente, documento, detail, signal);
      documento.lecturas = detail === 'low' ? lecturas : completarLecturas(documento.lecturas, lecturas);
      if (detail === 'low' && documento.lecturas.some(lectura => !lectura.factura)) {
        documento.estado = 'segunda';
      } else {
        documento.estado = documento.lecturas.some(lectura => lectura.factura) ? 'valida' : 'fallida';
      }
    } catch (error) {
      if (!(error instanceof ErrorFactura)) throw error;
      documento.estado = detail === 'low' ? 'segunda'
        : documento.lecturas.some(lectura => lectura.factura) ? 'valida' : 'fallida';
      documento.motivo = error.message;
    } finally {
      documento.segundos += performance.now() - comienzo;
    }
  }
  try {
    cliente = abrirCliente(clave);
    for (let i = 0; i < lista.length; i += 10) {
      const resultados = await Promise.allSettled(lista.slice(i, i + 10).map(documento => procesar(documento, 'low')));
      const error = resultados.find(resultado => resultado.status === 'rejected');
      if (error) throw error.reason;
    }
    const pendientes = lista.filter(documento => documento.estado === 'segunda');
    if (pendientes.length) {
      tanda.pasada = 2;
      tanda.totalReintentos = pendientes.length;
      for (const documento of pendientes) await procesar(documento, 'high');
    }
    await enOrden(sesion, async () => {
      exigirLectura(sesion, lectura);
      await publicarSalida(sesion, tanda, performance.now() - inicio);
      tanda.etapa = 'terminada';
    });
  } catch (error) {
    if (signal.aborted) return;
    tanda.etapa = 'error';
    tanda.claveInvalida = error.status === 401 || error.status === 403;
    tanda.error = tanda.claveInvalida
      ? 'OpenAI rechazó la clave o el acceso al modelo. Revisa la clave y vuelve a cargar el lote.'
      : error.status === 429
        ? 'OpenAI ha limitado las solicitudes o la cuota. Revisa tu cuenta y vuelve a cargar el lote.'
        : 'No se pudo completar la tanda. Comprueba la conexión o vuelve a cargar el lote.';
    console.error('Error al procesar una tanda:', error.name, error.status ?? error.code ?? '');
  }
}

function completarLecturas(primera, segunda) {
  // La posición permite combinar resultados cuando las dos pasadas detectan el mismo número.
  if (primera.length === segunda.length) return primera.map((lectura, indice) => lectura.factura ? lectura : segunda[indice]);
  return primera.length > segunda.length ? primera : segunda;
}

function resumen(resultado) {
  const { documento, parte } = resultado;
  return {
    id: resultado.id, nombre: documento.nombre, extension: documento.extension,
    titulo: parte ? resultado.json ?? documento.raizNombre + '_' + parte : documento.nombre,
    posicion: resultado.posicion, totalFacturas: resultado.totalFacturas,
    estado: resultado.factura ? 'valida' : 'fallida', segundos: segundos(documento.segundos),
    motivo: resultado.motivo, json: resultado.json
  };
}

async function servirOriginal(req, res, documento) {
  const { size } = await stat(documento.original);
  const headers = { 'Content-Type': formatos[documento.extension], 'Accept-Ranges': 'bytes' };
  if (documento.extension === 'svg') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
  let inicio = 0;
  let fin = size - 1;
  let estado = 200;
  if (req.headers.range) {
    const rango = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (rango) {
      if (rango[1]) {
        inicio = Number(rango[1]);
        if (rango[2]) fin = Math.min(fin, Number(rango[2]));
      } else if (rango[2]) {
        inicio = Math.max(0, size - Number(rango[2]));
      } else inicio = size;
    }
    if (!rango || inicio > fin || inicio >= size) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + size });
      res.end();
      return;
    }
    estado = 206;
    headers['Content-Range'] = 'bytes ' + inicio + '-' + fin + '/' + size;
  }
  res.writeHead(estado, { ...headers, 'Content-Length': fin - inicio + 1 });
  if (req.method === 'HEAD') res.end();
  else await pipeline(createReadStream(documento.original, { start: inicio, end: fin }), res);
}

const servidor = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'");
  try {
    const metodo = req.method;
    if (!origenPublico && !hostsLocales.test(req.headers.host ?? '')) {
      throw new ErrorHttp(403, 'Usa localhost o configura PUBLIC_ORIGIN para el acceso desde otro equipo.');
    }
    const origen = origenPublico || 'http://' + req.headers.host;
    const url = new URL(req.url, 'http://local');
    if (metodo === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (!url.pathname.startsWith('/api/')) throw new ErrorHttp(404, 'Página no encontrada.');
    if (metodo !== 'GET' && metodo !== 'HEAD'
      && (req.headers.origin !== origen || req.headers['sec-fetch-site'] === 'cross-site')) {
      throw new ErrorHttp(403, 'La solicitud debe hacerse desde la página de la aplicación.');
    }
    if (metodo === 'POST' && url.pathname === '/api/sesion') {
      await iniciar(req, res, origen);
      return;
    }

    const id = req.headers.cookie?.match(/(?:^|;\s*)lector_sesion=([^;]+)/)?.[1];
    const sesion = sesiones.get(id);
    const lectura = req.headers['x-lector-sesion'] ?? url.searchParams.get('lectura');
    exigirLectura(sesion, lectura);
    if (metodo === 'GET' && url.pathname === '/api/estado') {
      const tanda = sesion.tanda;
      enviar(res, 200, {
        facturas: [...sesion.facturas.values()].map(resumen),
        segundosLote: sesion.tiempos.reduce((total, [archivo, duracion]) =>
          archivo === 'TOTAL_TANDA' ? total + Number(duracion) : total, 0),
        tanda: tanda && {
          id: tanda.id, etapa: tanda.etapa, pasada: tanda.pasada, totalReintentos: tanda.totalReintentos,
          error: tanda.error, claveInvalida: tanda.claveInvalida,
          documentos: [...tanda.documentos.values()].map(documento => ({
            id: documento.id, nombre: documento.nombre, extension: documento.extension,
            estado: documento.estado, segundos: segundos(documento.segundos), motivo: documento.motivo
          }))
        }
      });
      return;
    }

    const rutaFactura = /^\/api\/(factura|original)\/([a-f0-9-]{36})$/.exec(url.pathname);
    if (rutaFactura && (metodo === 'GET' || metodo === 'HEAD')) {
      const resultado = sesion.facturas.get(rutaFactura[2]);
      if (!resultado) throw new ErrorHttp(404, 'La factura no existe en el lote.');
      if (rutaFactura[1] === 'original') await servirOriginal(req, res, resultado.documento);
      else enviar(res, 200, { ...resumen(resultado), factura: resultado.factura });
      return;
    }
    if (metodo === 'GET' && url.pathname === '/api/descarga') {
      const zip = await enOrden(sesion, async () => {
        exigirLectura(sesion, lectura);
        if (!sesion.tiempos.length) throw new ErrorHttp(404, 'Todavía no hay resultados para descargar.');
        const archivo = new AdmZip();
        for (const factura of sesion.facturas.values()) {
          if (factura.json) archivo.addFile(factura.json, Buffer.from(JSON.stringify(factura.factura, null, 2) + '\n'));
        }
        archivo.addFile('timing.csv', await readFile(path.join(sesion.salida, 'timing.csv')));
        return archivo.toBuffer();
      });
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="resultados-facturas.zip"' });
      res.end(zip);
      return;
    }

    await enOrden(sesion, async () => {
      exigirLectura(sesion, lectura);
      if (metodo === 'POST' && url.pathname === '/api/clave') {
        const { clave } = await leerJson(req, 4096);
        if (typeof clave !== 'string' || !/^[!-~]{12,512}$/.test(clave) || /[#"\\]/.test(clave)) {
          throw new ErrorHttp(400, 'Introduce una clave de API válida.');
        }
        await escribirAtomico(path.join(sesion.carpeta, '.env'), 'API_KEY=' + clave + '\n');
        enviar(res, 200, { claveGuardada: true });
        return;
      }
      if (metodo === 'POST' && url.pathname === '/api/tandas') {
        if (sesion.tanda?.etapa === 'procesando') throw new ErrorHttp(409, 'La tanda actual todavía se está procesando.');
        const { modo } = await leerJson(req, 4096);
        if (!['anadir', 'nuevo'].includes(modo)) throw new ErrorHttp(400, 'Selecciona qué hacer con el lote.');
        if (!await leerClave(sesion)) throw new ErrorHttp(400, 'Guarda primero tu clave de OpenAI.');
        const tanda = { id: randomUUID(), modo, etapa: 'cargando', documentos: new Map(), abortador: new AbortController() };
        sesion.tanda = tanda;
        enviar(res, 201, { id: tanda.id });
        return;
      }
      const carga = /^\/api\/tandas\/([a-f0-9-]{36})\/documentos\/([a-f0-9-]{36})\/(original|ligera|alta)$/.exec(url.pathname);
      if (metodo === 'PUT' && carga) {
        const tanda = exigirTanda(sesion, carga[1], 'cargando');
        await guardarDocumento(req, sesion, tanda, carga[2], carga[3], url.searchParams.get('nombre'));
        enviar(res, 200, { guardado: true });
        return;
      }
      const ejecutar = /^\/api\/tandas\/([a-f0-9-]{36})\/ejecutar$/.exec(url.pathname);
      if (metodo === 'POST' && ejecutar) {
        const tanda = exigirTanda(sesion, ejecutar[1], 'cargando');
        if (!tanda.documentos.size) throw new ErrorHttp(400, 'Selecciona al menos una factura.');
        const clave = await leerClave(sesion);
        if (!clave) throw new ErrorHttp(400, 'Guarda primero tu clave de OpenAI.');
        tanda.etapa = 'procesando';
        tanda.pasada = 1;
        enviar(res, 202, { procesando: true });
        void procesarTanda(sesion, tanda, clave, lectura);
        return;
      }
      if (metodo === 'PUT' && rutaFactura?.[1] === 'factura') {
        if (sesion.tanda?.etapa === 'procesando') throw new ErrorHttp(409, 'Espera a que termine el análisis para editar.');
        const resultado = sesion.facturas.get(rutaFactura[2]);
        if (!resultado?.json) throw new ErrorHttp(404, 'La factura no está disponible para editar.');
        const factura = validarFactura(await leerJson(req), { subtotalAsumido: resultado.subtotalAsumido });
        await escribirAtomico(path.join(sesion.salida, resultado.json), JSON.stringify(factura, null, 2) + '\n');
        resultado.factura = factura;
        enviar(res, 200, { ...resumen(resultado), factura });
        return;
      }
      throw new ErrorHttp(404, 'Operación no encontrada.');
    });
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (error instanceof ErrorFactura) enviar(res, 422, { error: error.message });
    else if (error instanceof ErrorHttp) enviar(res, error.status, { error: error.message });
    else {
      console.error('Error del servidor:', error.name, error.code ?? '');
      enviar(res, 500, { error: 'Ha ocurrido un error en la aplicación. Vuelve a intentarlo.' });
    }
  }
});

servidor.listen(puerto, host, () => {
  const direccion = servidor.address();
  const local = origenPublico || 'http://127.0.0.1:' + direccion.port;
  console.log('Lector de Facturas: ' + local);
  if (process.env.LECTOR_ABRIR_NAVEGADOR === '1') {
    const [programa, ...args] = process.platform === 'win32'
      ? ['rundll32.exe', 'url.dll,FileProtocolHandler', local]
      : [process.platform === 'darwin' ? 'open' : 'xdg-open', local];
    const navegador = spawn(programa, args, { stdio: 'ignore' });
    navegador.on('error', () => console.log('Abre el enlace anterior en el navegador.'));
    navegador.unref();
  }
});
