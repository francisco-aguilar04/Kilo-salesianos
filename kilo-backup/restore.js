// restore.js
// Vuelve a escribir en Firestore un backup hecho con backup.js.
//
// Uso NORMAL (emulador, seguro):
//   1) En el proyecto Angular:   firebase emulators:start --only firestore
//   2) En esta carpeta:          FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node restore.js backups/backup-XXXX.json
//
// Uso en PRODUCCIÓN (solo en una emergencia real):
//   node restore.js backups/backup-XXXX.json --produccion --confirmar=<id-del-proyecto>
//
// Ojo: restaurar SOBRESCRIBE los documentos con el mismo id, pero NO borra
// los documentos que se hayan creado después del backup.

const fs = require('fs');
const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore, Timestamp, GeoPoint } = require('firebase-admin/firestore');

// ---------------------------------------------------------------------
// 1. Leer argumentos
// ---------------------------------------------------------------------
const args = process.argv.slice(2);
const archivo = args.find((a) => !a.startsWith('--'));
const modoProduccion = args.includes('--produccion');
const confirmacion = (args.find((a) => a.startsWith('--confirmar=')) || '').split('=')[1];
const hostEmulador = process.env.FIRESTORE_EMULATOR_HOST;

if (!archivo) {
  console.error('Falta el archivo. Ejemplo: node restore.js backups/backup-XXXX.json');
  process.exit(1);
}

const backup = JSON.parse(fs.readFileSync(path.resolve(archivo), 'utf8'));

// ---------------------------------------------------------------------
// 2. GUARDA: decidir a dónde escribimos y bloquear errores peligrosos
// ---------------------------------------------------------------------
// firebase-admin funciona así: si existe la variable FIRESTORE_EMULATOR_HOST,
// TODO lo que escribe va al emulador; si no existe, va a producción.
// Por eso la guarda mira esa variable antes de nada.
if (!modoProduccion) {
  if (!hostEmulador) {
    console.error(
      'No está definida FIRESTORE_EMULATOR_HOST, así que se escribiría en PRODUCCIÓN.\n' +
        'Arranca el emulador y define la variable (mira el README).\n' +
        'Si de verdad quieres restaurar producción usa --produccion --confirmar=<id-del-proyecto>.',
    );
    process.exit(1);
  }
  // En el emulador no hace falta clave: basta con el id del proyecto.
  // Tiene que coincidir con el que usa el emulador para verlo en su interfaz.
  const projectId = process.env.GCLOUD_PROJECT || backup.proyecto;
  initializeApp({ projectId });
  console.log(`Restaurando en el EMULADOR (${hostEmulador}), proyecto "${projectId}"`);
} else {
  if (hostEmulador) {
    console.error(
      'Has puesto --produccion pero FIRESTORE_EMULATOR_HOST está definida. Quítala primero.',
    );
    process.exit(1);
  }
  const clave = require('./clave-servicio.json');
  // Hay que escribir a mano el id del proyecto: así no se lanza "sin querer"
  if (confirmacion !== clave.project_id) {
    console.error(
      `Para escribir en PRODUCCIÓN añade --confirmar=${clave.project_id}\n` +
        '(se pide a propósito para que no se pueda hacer por accidente).',
    );
    process.exit(1);
  }
  if (backup.proyecto !== clave.project_id) {
    console.error(
      `El backup es del proyecto "${backup.proyecto}" y la clave de "${clave.project_id}". No se restaura.`,
    );
    process.exit(1);
  }
  initializeApp({ credential: cert(clave) });
  console.log(`⚠️  Restaurando en PRODUCCIÓN, proyecto "${clave.project_id}"`);
}

const db = getFirestore();

// ---------------------------------------------------------------------
// 3. Deserializar: lo contrario que en backup.js
// ---------------------------------------------------------------------
// Donde veamos un objeto con "_tipo", volvemos a crear el tipo de Firestore.
function deserializar(valor) {
  if (valor === null) return null;
  if (Array.isArray(valor)) return valor.map(deserializar);

  if (typeof valor === 'object') {
    switch (valor._tipo) {
      case 'timestamp':
        return Timestamp.fromDate(new Date(valor.valor));
      case 'ref':
        return db.doc(valor.path);
      case 'geopoint':
        return new GeoPoint(valor.lat, valor.lng);
      case 'bytes':
        return Buffer.from(valor.base64, 'base64');
    }
    const resultado = {};
    for (const [campo, v] of Object.entries(valor)) {
      resultado[campo] = deserializar(v);
    }
    return resultado;
  }
  return valor;
}

// ---------------------------------------------------------------------
// 4. Escribir de forma recursiva con BulkWriter
// ---------------------------------------------------------------------
// BulkWriter agrupa las escrituras y reintenta solo si algo falla,
// así no tenemos que preocuparnos del límite de 500 por lote.
const writer = db.bulkWriter();
const contador = {};

function restaurarColeccion(coleccionRef, documentos, nombreRaiz) {
  for (const doc of documentos) {
    const ref = coleccionRef.doc(doc.id); // mismo id que tenía
    writer.set(ref, deserializar(doc.datos));
    contador[nombreRaiz] = (contador[nombreRaiz] || 0) + 1;

    for (const [nombreSub, docsSub] of Object.entries(doc.subcolecciones || {})) {
      restaurarColeccion(ref.collection(nombreSub), docsSub, nombreRaiz);
    }
  }
}

async function main() {
  console.log(`Backup del ${backup.fecha}\n`);
  for (const [nombre, documentos] of Object.entries(backup.colecciones)) {
    restaurarColeccion(db.collection(nombre), documentos, nombre);
  }
  await writer.close(); // espera a que terminen todas las escrituras

  console.log('Documentos escritos por colección (incluye subcolecciones):');
  for (const [nombre, total] of Object.entries(contador)) {
    console.log(`  ${nombre.padEnd(15)} ${total}`);
  }
  console.log('\nRestauración terminada.');
}

main().catch((error) => {
  console.error('Error restaurando:', error);
  process.exit(1);
});
