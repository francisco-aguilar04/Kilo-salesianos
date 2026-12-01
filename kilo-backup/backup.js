// backup.js
// Copia de seguridad COMPLETA de Firestore en un archivo JSON.
// Uso:  node backup.js        (o  npm run backup)
//
// Por qué no usamos "gcloud firestore export": esa exportación oficial
// necesita el plan Blaze (de pago). En el plan Spark lo hacemos a mano
// con el SDK de administrador (firebase-admin), que se salta las reglas
// de seguridad porque se autentica con una cuenta de servicio.

const fs = require('fs');
const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const {
  getFirestore,
  Timestamp,
  DocumentReference,
  GeoPoint,
} = require('firebase-admin/firestore');

// ---------------------------------------------------------------------
// 1. Conexión con el proyecto REAL usando la clave de la cuenta de servicio
// ---------------------------------------------------------------------
// Si alguien ha dejado puesta la variable del emulador, el backup se haría
// del emulador y no de producción. Lo avisamos para que no haya sorpresas.
if (process.env.FIRESTORE_EMULATOR_HOST) {
  console.error(
    `FIRESTORE_EMULATOR_HOST está definida (${process.env.FIRESTORE_EMULATOR_HOST}).\n` +
      'El backup se haría del EMULADOR, no de producción. Quítala y vuelve a lanzarlo.',
  );
  process.exit(1);
}

const clave = require('./clave-servicio.json');
initializeApp({ credential: cert(clave) });
const db = getFirestore();

// ---------------------------------------------------------------------
// 2. Serializar: convertir los tipos especiales de Firestore a JSON
// ---------------------------------------------------------------------
// JSON solo entiende texto, números, booleanos, null, arrays y objetos.
// Un Timestamp o una referencia, si los pasamos tal cual a JSON.stringify,
// se convierten en un objeto "raro" y al restaurar ya no sabríamos qué eran.
// Por eso los marcamos con "_tipo" para poder reconstruirlos en restore.js.
function serializar(valor) {
  if (valor === null || valor === undefined) return null;

  if (valor instanceof Timestamp) {
    return { _tipo: 'timestamp', valor: valor.toDate().toISOString() };
  }
  if (valor instanceof DocumentReference) {
    return { _tipo: 'ref', path: valor.path }; // p. ej. "categorias/abc123"
  }
  if (valor instanceof GeoPoint) {
    return { _tipo: 'geopoint', lat: valor.latitude, lng: valor.longitude };
  }
  if (Buffer.isBuffer(valor) || valor instanceof Uint8Array) {
    return { _tipo: 'bytes', base64: Buffer.from(valor).toString('base64') };
  }
  if (Array.isArray(valor)) {
    return valor.map(serializar);
  }
  if (typeof valor === 'object') {
    // Mapa normal (objeto anidado): serializamos cada campo
    const resultado = {};
    for (const [campo, v] of Object.entries(valor)) {
      resultado[campo] = serializar(v);
    }
    return resultado;
  }
  // string, number, boolean: se quedan igual
  return valor;
}

// ---------------------------------------------------------------------
// 3. Recorrer una colección de forma RECURSIVA
// ---------------------------------------------------------------------
// Para cada documento guardamos su id, sus datos y sus subcolecciones.
// Las subcolecciones no vienen con doc.data(): hay que pedirlas aparte
// con listCollections(), y cada una se recorre con esta misma función.
async function exportarColeccion(coleccionRef) {
  const snapshot = await coleccionRef.get();
  const documentos = [];

  for (const doc of snapshot.docs) {
    const subcolecciones = {};
    const subRefs = await doc.ref.listCollections();
    for (const sub of subRefs) {
      subcolecciones[sub.id] = await exportarColeccion(sub);
    }

    documentos.push({
      id: doc.id,
      datos: serializar(doc.data()),
      subcolecciones,
    });
  }
  return documentos;
}

// Cuenta documentos incluyendo los de las subcolecciones (para el resumen)
function contarDocumentos(documentos) {
  let total = documentos.length;
  for (const doc of documentos) {
    for (const sub of Object.values(doc.subcolecciones)) {
      total += contarDocumentos(sub);
    }
  }
  return total;
}

// ---------------------------------------------------------------------
// 4. Programa principal
// ---------------------------------------------------------------------
async function main() {
  console.log(`Haciendo backup del proyecto "${clave.project_id}"...`);

  // Colecciones de la raíz: usuarios, categorias, asociaciones, cajas, contadores...
  // Con listCollections() no hace falta escribir los nombres a mano, así que
  // si mañana se crea una colección nueva también entra en el backup.
  const raiz = await db.listCollections();

  const backup = {
    proyecto: clave.project_id,
    fecha: new Date().toISOString(),
    colecciones: {},
  };

  for (const coleccion of raiz) {
    backup.colecciones[coleccion.id] = await exportarColeccion(coleccion);
  }

  // Nombre del archivo: los ":" de la hora no se permiten en Windows
  const marca = backup.fecha.replace(/:/g, '-');
  const carpeta = path.join(__dirname, 'backups');
  fs.mkdirSync(carpeta, { recursive: true });
  const archivo = path.join(carpeta, `backup-${marca}.json`);
  fs.writeFileSync(archivo, JSON.stringify(backup, null, 2), 'utf8');

  // Resumen por colección, para comprobar a ojo que no falta nada
  console.log('\nDocumentos por colección (incluye subcolecciones):');
  let totalGeneral = 0;
  for (const [nombre, docs] of Object.entries(backup.colecciones)) {
    const total = contarDocumentos(docs);
    totalGeneral += total;
    console.log(`  ${nombre.padEnd(15)} ${total}`);
  }
  console.log(`  ${'TOTAL'.padEnd(15)} ${totalGeneral}`);
  console.log(`\nGuardado en: ${archivo}`);
}

main().catch((error) => {
  console.error('Error haciendo el backup:', error);
  process.exit(1);
});
