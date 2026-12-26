const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const path = require('path');

const app = express();
// ==========================================
// POLÍTICA DE SEGURIDAD DEL NAVEGADOR (CSP)
// Limita de dónde puede cargar código y a dónde puede enviar datos la página. Las librerías externas están fijadas
// por versión y verificadas por huella (SRI) en index.html. La app usa Babel y Tailwind en el navegador, por eso
// se necesitan 'unsafe-inline' y 'unsafe-eval'; el resto de las reglas sí cierran el envío de datos a otros sitios.
// ==========================================
const CSP = "default-src 'self'; "
    + "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.tailwindcss.com https://unpkg.com https://cdn.jsdelivr.net; "
    + "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; "
    + "img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self' blob:; "
    + "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests";

app.set('trust proxy', 1); // Render está detrás de un proxy: así se ve la IP real
app.disable('x-powered-by');

// ==========================================
// CABECERAS DE SEGURIDAD
// ==========================================
app.use((req, res, next) => {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'strict-origin-when-cross-origin',
        'Strict-Transport-Security': 'max-age=15552000; includeSubDomains',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Resource-Policy': 'same-origin',
        // Política de seguridad del navegador: solo se ejecuta el código de la propia página (verificado por huella)
        // y no se puede enviar nada a otros sitios. Aunque alguien lograra inyectar un script, no se ejecuta.
        'Content-Security-Policy': CSP
    });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
});

// Sin CORS: la app y la API viven en el mismo dominio, así que ninguna otra web puede usar tu API desde un navegador.
app.use(express.json({ limit: '1mb' }));

// ==========================================
// BASE DE DATOS (Supabase, Pooler)
// ==========================================
if (!process.env.DATABASE_URL) {
    console.error('Falta la variable de entorno DATABASE_URL');
}
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false },
    max: 10,
    connectionTimeoutMillis: 10000
});
pool.on('error', (err) => console.error('Error inesperado en la conexión a la base:', err.message));

// Un hash de bcrypt siempre empieza con $2a$, $2b$ o $2y$
const isHash = (v) => typeof v === 'string' && /^\$2[aby]\$/.test(v);
const DUMMY_HASH = bcrypt.hashSync('contrasena-falsa-para-igualar-tiempos', 10);

// Tareas de arranque (se pueden repetir sin problema)
const listo = (async () => {
    try {
        const c = await pool.connect();
        console.log('¡Conexión exitosa a la base de datos de Supabase en la nube! 🟢');
        c.release();
    } catch (err) {
        return console.error('Error al conectar a Supabase:', err.message);
    }
    try {
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS Foto TEXT');
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS AceptoVersion TEXT');
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS AceptoEn TIMESTAMPTZ');
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS Config TEXT');
        // Versión de sesión: al cambiar o resetear la contraseña sube y las sesiones anteriores dejan de valer
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS TokenVer INTEGER NOT NULL DEFAULT 0');
        // Clave temporal entregada por el gimnasio: obliga a elegir una nueva al ingresar
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS DebeCambiarClave BOOLEAN NOT NULL DEFAULT false');
    } catch (e) { console.error('No se pudieron revisar las columnas de Usuarios:', e.message); }
    // Gimnasios: cada uno tiene un código; los usuarios pueden pertenecer a uno o a ninguno (independientes)
    try {
        await pool.query(`CREATE TABLE IF NOT EXISTS Gimnasios (
            Id SERIAL PRIMARY KEY,
            Nombre TEXT NOT NULL,
            Codigo TEXT NOT NULL UNIQUE,
            Activo BOOLEAN NOT NULL DEFAULT TRUE,
            CreadoEn TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
        await pool.query('ALTER TABLE Gimnasios ENABLE ROW LEVEL SECURITY');
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS GimnasioId INT REFERENCES Gimnasios(Id) ON DELETE SET NULL');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_usuarios_gimnasio ON Usuarios (GimnasioId)');
        // Roles (alumno / profesor / dueno), cuota, baja y profesor asignado
        await pool.query("ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS Rol TEXT NOT NULL DEFAULT 'alumno'");
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS CuotaHasta DATE');
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS Baja BOOLEAN NOT NULL DEFAULT FALSE');
        await pool.query('ALTER TABLE Usuarios ADD COLUMN IF NOT EXISTS ProfesorId INT REFERENCES Usuarios(Id) ON DELETE SET NULL');
        await pool.query('ALTER TABLE Gimnasios ADD COLUMN IF NOT EXISTS DiasGracia INT NOT NULL DEFAULT 5');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_usuarios_profesor ON Usuarios (ProfesorId)');
        await pool.query('ALTER TABLE RutinasEntrenamiento ADD COLUMN IF NOT EXISTS CreadaPor INT');
        await pool.query(`CREATE TABLE IF NOT EXISTS PlantillasRutina (
            Id SERIAL PRIMARY KEY,
            UsuarioId INT NOT NULL REFERENCES Usuarios(Id) ON DELETE CASCADE,
            Nombre TEXT NOT NULL,
            Dias TEXT NOT NULL,
            CreadoEn TIMESTAMPTZ NOT NULL DEFAULT now()
        )`);
        await pool.query('ALTER TABLE PlantillasRutina ENABLE ROW LEVEL SECURITY');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_plantillas_usuario ON PlantillasRutina (UsuarioId)');
    } catch (e) { console.error('No se pudieron preparar las tablas de gimnasios:', e.message); }
    // Defensa extra: todas las tablas con seguridad por filas activada. Supabase expone una API pública para las tablas
    // que no la tienen; así queda cerrada. El servidor entra con el rol "postgres", que no se ve afectado.
    try {
        await pool.query(`DO $$ DECLARE t record; BEGIN
            FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
                BEGIN EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.tablename);
                EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'sin permiso para %', t.tablename; END;
            END LOOP; END $$;`);
    } catch (e) { console.error('No se pudo activar la seguridad por filas:', e.message); }
    // Cualquier contraseña que siga guardada en texto plano pasa a hash
    try {
        const r = await pool.query("SELECT Id, Password FROM Usuarios WHERE Password IS NOT NULL AND Password NOT LIKE '$2%'");
        for (const u of r.rows) {
            const plano = u.password || u.Password;
            const hash = await bcrypt.hash(String(plano), 10);
            await pool.query('UPDATE Usuarios SET Password = $1 WHERE Id = $2', [hash, u.id || u.Id]);
        }
        if (r.rows.length) console.log(`Contraseñas pasadas a hash: ${r.rows.length}`);
    } catch (e) { console.error('No se pudo revisar las contraseñas:', e.message); }
})();
// Ningún pedido de la API se atiende hasta que terminen las tareas de arranque
app.use('/api', (req, res, next) => { listo.then(() => next(), () => next()); });

// ==========================================
// SESIÓN CON TOKEN FIRMADO (sin librerías extra)
// ==========================================
let SECRET = process.env.TOKEN_SECRET || '';
if (!SECRET) {
    console.warn('⚠️  Falta TOKEN_SECRET en Render: se usa una clave temporal y las sesiones se cierran en cada reinicio.');
    SECRET = crypto.randomBytes(48).toString('hex');
} else if (SECRET.length < 32) {
    console.warn('⚠️  TOKEN_SECRET es corta (menos de 32 caracteres). Conviene una más larga.');
}
const DIAS_TOKEN = 30;
const firmarToken = (uid, ver = 0) => {
    const payload = Buffer.from(JSON.stringify({ u: uid, v: Number(ver) || 0, e: Date.now() + DIAS_TOKEN * 86400000 })).toString('base64url');
    const firma = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
    return payload + '.' + firma;
};
const verificarToken = (token) => {
    try {
        const [payload, firma] = String(token || '').split('.');
        if (!payload || !firma) return null;
        const esperada = crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
        const a = Buffer.from(firma), b = Buffer.from(esperada);
        if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
        const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!data.u || !data.e || data.e < Date.now()) return null;
        return { uid: Number(data.u), ver: Number(data.v) || 0 };
    } catch (e) { return null; }
};

// ==========================================
// LÍMITES DE INTENTOS (en memoria)
// ==========================================
const contadores = new Map(); // clave -> { n, reset }
setInterval(() => {
    const ahora = Date.now();
    for (const [k, v] of contadores) if (v.reset <= ahora) contadores.delete(k);
}, 60000).unref();

const tocar = (clave, ventanaMs) => {
    const ahora = Date.now();
    let c = contadores.get(clave);
    if (!c || c.reset <= ahora) { c = { n: 0, reset: ahora + ventanaMs }; contadores.set(clave, c); }
    c.n++;
    return c;
};
const consultar = (clave) => {
    const c = contadores.get(clave);
    return c && c.reset > Date.now() ? c : null;
};
const limpiar = (clave) => contadores.delete(clave);

const VENTANA_LOGIN = 15 * 60 * 1000;
const MAX_FALLOS_USUARIO = 8;   // por IP + nombre
const MAX_FALLOS_IP = 40;       // por IP (en un gimnasio muchos comparten la misma IP del wifi)

// ==========================================
// VALIDACIÓN
// ==========================================
const esTexto = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
const numEntre = (v, min, max) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) && n >= min && n <= max ? n : null;
};
const entero = (v, min, max) => {
    const n = Number(v);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
};
const fechaValida = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const OBJETIVOS = ['mantenimiento', 'definicion', 'volumen'];
const setsValidos = (s) => {
    if (typeof s !== 'string' || s.length > 20000) return false;
    try { return Array.isArray(JSON.parse(s)); } catch (e) { return false; }
};
// Código de gimnasio: se ignoran mayúsculas, espacios y guiones
const normalizarCodigo = (v) => {
    if (typeof v !== 'string') return null;
    const c = v.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return c.length >= 6 && c.length <= 12 ? c : null;
};
const buscarGimnasio = async (codigo) => {
    const r = await pool.query('SELECT Id, Nombre FROM Gimnasios WHERE Codigo = $1 AND Activo = TRUE', [codigo]);
    return r.rows[0] ? { id: r.rows[0].id || r.rows[0].Id, nombre: r.rows[0].nombre || r.rows[0].Nombre } : null;
};
// Frena a quien pruebe códigos al azar (solo cuentan los intentos fallidos)
const VENTANA_CODIGO = 60 * 60 * 1000, MAX_CODIGOS_MALOS = 15;
const codigosBloqueado = (ip) => { const c = consultar('cod:' + ip); return !!(c && c.n >= MAX_CODIGOS_MALOS); };
const escaparLike = (s) => s.replace(/[\\%_]/g, (m) => '\\' + m);

const normalizarUsuario = (u) => {
    const id = u.id || u.Id;
    const nombre = u.nombre || u.Nombre;
    const peso = u.peso || u.Peso;
    const altura = u.altura || u.Altura;
    const edad = u.edad || u.Edad;
    const actividad = u.actividad || u.Actividad;
    const objetivo = u.objetivo || u.Objetivo;
    const foto = u.foto || u.Foto || null;
    const rol = u.rol || u.Rol || 'alumno';
    const cuotaTxt = u.cuotatxt || u.CuotaTxt || null;
    const atraso = (u.atraso === null || u.atraso === undefined) ? null : Number(u.atraso);
    const gracia = Number(u.gracia !== undefined && u.gracia !== null ? u.gracia : 5);
    let cuotaEstado = 'sin_fecha';
    if (atraso !== null) cuotaEstado = atraso <= 0 ? 'al_dia' : (atraso <= gracia ? 'gracia' : 'vencida');
    const graciaRestante = cuotaEstado === 'gracia' ? gracia - atraso : null;
    return {
        id, Id: id,
        nombre, Nombre: nombre,
        peso, Peso: peso,
        altura, Altura: altura,
        edad, Edad: edad,
        actividad, Actividad: actividad,
        objetivo, Objetivo: objetivo,
        foto, Foto: foto,
        gimnasio: (u.gimnasioid || u.GimnasioId) ? { id: u.gimnasioid || u.GimnasioId, nombre: u.gimnasionombre || u.GimnasioNombre, activo: (u.gimnasioactivo !== undefined ? u.gimnasioactivo : u.GimnasioActivo) !== false } : null,
        aceptoVersion: u.aceptoversion || u.AceptoVersion || null,
        debeCambiarClave: !!(u.debecambiarclave || u.DebeCambiarClave),
        rol, baja: !!(u.baja || u.Baja), cuotaHasta: cuotaTxt || null, cuotaEstado, graciaRestante,
        acceso: true
    };
};
const HOY_SQL = "(now() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date";
const COLUMNAS_USUARIO = "Id, Nombre, Peso, Altura, Edad, Actividad, Objetivo, Foto, GimnasioId, Rol, Baja, AceptoVersion, TokenVer, DebeCambiarClave, "
    + "to_char(CuotaHasta, 'YYYY-MM-DD') AS CuotaTxt, "
    + "(CASE WHEN CuotaHasta IS NULL THEN NULL ELSE (" + HOY_SQL + " - CuotaHasta) END) AS Atraso, "
    + "(SELECT g.DiasGracia FROM Gimnasios g WHERE g.Id = Usuarios.GimnasioId) AS Gracia, "
    + "(SELECT g.Nombre FROM Gimnasios g WHERE g.Id = Usuarios.GimnasioId) AS GimnasioNombre, "
    + "(SELECT g.Activo FROM Gimnasios g WHERE g.Id = Usuarios.GimnasioId) AS GimnasioActivo";

// Versión vigente de los Términos y la Política de privacidad. Si se cambia el texto en index.html,
// se cambia también acá y todos los usuarios deben volver a aceptar.
const LEGAL_VERSION = '2026-12-24';
const CONTACTO = 'contacto.ruko@gmail.com';
const aceptoLegal = (b) => b && b.aceptaTerminos === true && b.consentimientoSalud === true && b.version === LEGAL_VERSION;

const falla = (res, err, mensaje, codigo = 500) => {
    console.error(mensaje + ':', err && err.message ? err.message : err);
    res.status(codigo).json({ error: mensaje });
};

// Diagnóstico mínimo: abrí /api/health. Los detalles de un error quedan en los Logs de Render.
app.get('/api/health', async (req, res) => {
    try {
        await pool.query('SELECT 1');
        res.json({ ok: true });
    } catch (e) {
        console.error('Health: la base no responde:', e.message, e.code || '');
        res.status(500).json({ ok: false });
    }
});

// ==========================================
// REGISTRO Y LOGIN (públicos, con límites)
// ==========================================
app.post('/api/register', async (req, res) => {
    try {
        const ip = req.ip;
        const claveReg = 'reg:' + ip;
        const c = consultar(claveReg);
        if (c && c.n >= 10) return res.status(429).json({ error: 'Demasiados registros desde esta conexión. Probá más tarde.' });

        const nombre = typeof req.body.nombre === 'string' ? req.body.nombre.trim() : '';
        const password = typeof req.body.password === 'string' ? req.body.password : '';
        if (!nombre || !password) return res.status(400).json({ error: 'Completá nombre y contraseña.' });
        if (!/^[\p{L}\p{N} ._-]{3,30}$/u.test(nombre)) {
            return res.status(400).json({ error: 'El nombre debe tener entre 3 y 30 caracteres (letras, números, espacio, punto, guion).' });
        }
        if (password.length < 6 || password.length > 64) {
            return res.status(400).json({ error: 'La contraseña debe tener entre 6 y 64 caracteres.' });
        }
        if (!aceptoLegal(req.body)) {
            return res.status(400).json({ error: 'Para registrarte tenés que aceptar los Términos y la Política de privacidad y dar tu consentimiento. Si ya los aceptaste, recargá la página.' });
        }
        const codigoTexto = typeof req.body.codigo === 'string' ? req.body.codigo.trim() : '';
        if (!codigoTexto) return res.status(400).json({ error: 'Ingresá el código de tu gimnasio.' });
        tocar(claveReg, 60 * 60 * 1000);

        // El código de gimnasio es obligatorio: RUKO es solo para los gimnasios (y el grupo que vos armes)
        if (codigosBloqueado(ip)) return res.status(429).json({ error: 'Demasiados códigos incorrectos. Probá más tarde.' });
        const cod = normalizarCodigo(codigoTexto);
        const gimnasio = cod ? await buscarGimnasio(cod) : null;
        if (!gimnasio) {
            tocar('cod:' + ip, VENTANA_CODIGO);
            return res.status(400).json({ error: 'Código de gimnasio inválido.' });
        }

        const existe = await pool.query('SELECT Id FROM Usuarios WHERE Nombre = $1', [nombre]);
        if (existe.rows.length > 0) return res.status(400).json({ error: 'Ese nombre ya está en uso.' });

        const hash = await bcrypt.hash(password, 10);
        await pool.query(
            'INSERT INTO Usuarios (Nombre, Password, Peso, Altura, Edad, Actividad, Objetivo, GimnasioId, AceptoVersion, AceptoEn) VALUES ($1, $2, 75, 175, 20, 1.55, $3, $4, $5, now())',
            [nombre, hash, 'mantenimiento', gimnasio.id, LEGAL_VERSION]
        );
        res.json({ success: true, message: 'Usuario registrado correctamente' });
    } catch (err) {
        if (err && err.code === '23505') return res.status(400).json({ error: 'Ese nombre ya está en uso.' });
        falla(res, err, 'No se pudo completar el registro');
    }
});

app.post('/api/login', async (req, res) => {
    try {
        const nombre = typeof req.body.nombre === 'string' ? req.body.nombre.trim() : '';
        const password = typeof req.body.password === 'string' ? req.body.password : '';
        if (!nombre || !password || nombre.length > 60 || password.length > 200) {
            return res.status(401).json({ error: 'Nombre o contraseña incorrectos.' });
        }

        const kUser = `lu:${req.ip}|${nombre.toLowerCase()}`;
        const kIp = `li:${req.ip}`;
        const bU = consultar(kUser), bI = consultar(kIp);
        if ((bU && bU.n >= MAX_FALLOS_USUARIO) || (bI && bI.n >= MAX_FALLOS_IP)) {
            const reset = Math.max(bU ? bU.reset : 0, bI ? bI.reset : 0);
            res.set('Retry-After', String(Math.ceil((reset - Date.now()) / 1000)));
            return res.status(429).json({ error: 'Demasiados intentos. Esperá unos minutos y probá de nuevo.' });
        }

        const r = await pool.query('SELECT ' + COLUMNAS_USUARIO + ', Password FROM Usuarios WHERE Nombre = $1', [nombre]);
        const u = r.rows[0];
        const stored = u ? (u.password || u.Password) : null;

        let ok = false;
        if (u && isHash(stored)) {
            ok = await bcrypt.compare(password, stored);
        } else if (u && typeof stored === 'string') {
            // Cuenta que todavía tiene la contraseña sin hash (el arranque del servidor las convierte)
            const a = Buffer.from(stored), b = Buffer.from(password);
            ok = a.length === b.length && crypto.timingSafeEqual(a, b);
            if (ok) {
                const hash = await bcrypt.hash(password, 10);
                await pool.query('UPDATE Usuarios SET Password = $1 WHERE Id = $2', [hash, u.id || u.Id]);
            }
        } else {
            await bcrypt.compare(password, DUMMY_HASH); // mismo tiempo de respuesta si el usuario no existe
        }

        if (!ok) {
            tocar(kUser, VENTANA_LOGIN);
            tocar(kIp, VENTANA_LOGIN);
            return res.status(401).json({ error: 'Nombre o contraseña incorrectos.' });
        }

        limpiar(kUser);
        res.json({ success: true, token: firmarToken(Number(u.id || u.Id), u.tokenver || u.TokenVer || 0), usuario: normalizarUsuario(u) });
    } catch (err) {
        falla(res, err, 'No se pudo iniciar sesión');
    }
});

// ==========================================
// PORTERO: todo lo demás de /api exige sesión, y los datos son siempre los de quien inició sesión.
// Además, hay que pertenecer a un gimnasio activo (si no, solo se puede ver el perfil o ingresar un código).
// ==========================================
const estadoCache = new Map(); // uid -> { e, v, dc, t }
const estadoDe = async (uid) => {
    const c = estadoCache.get(uid);
    if (c && Date.now() - c.t < 15000) return c;
    const r = await pool.query(
        'SELECT u.GimnasioId AS gid, g.Activo AS activo, u.Rol AS rol, u.Baja AS baja, g.DiasGracia AS gracia, u.TokenVer AS ver, u.DebeCambiarClave AS dc, '
        + '(CASE WHEN u.CuotaHasta IS NULL THEN NULL ELSE (' + HOY_SQL + ' - u.CuotaHasta) END) AS atraso '
        + 'FROM Usuarios u LEFT JOIN Gimnasios g ON g.Id = u.GimnasioId WHERE u.Id = $1', [uid]);
    if (r.rows.length === 0) return null; // usuario inexistente
    const x = r.rows[0];
    let e = 'OK';
    if (!x.gid) e = 'GYM_NONE';
    else if (x.activo === false) e = 'GYM_INACTIVE';
    else if (x.baja && x.rol !== 'dueno') e = 'BAJA';
    else if (x.rol === 'alumno' && x.atraso !== null && Number(x.atraso) > Number(x.gracia === null ? 5 : x.gracia)) e = 'CUOTA_VENCIDA';
    if (estadoCache.size > 5000) estadoCache.clear();
    const info = { e, v: Number(x.ver) || 0, dc: !!x.dc, t: Date.now() };
    estadoCache.set(uid, info);
    return info;
};
const MENSAJES_GYM = {
    GYM_NONE: 'Ingresá el código de tu gimnasio para usar RUKO.',
    GYM_INACTIVE: 'Tu gimnasio no está activo. Consultá con tu gimnasio.',
    BAJA: 'Tu acceso fue dado de baja. Consultá con tu gimnasio.',
    CUOTA_VENCIDA: 'Tu cuota venció. Consultá con tu gimnasio para renovarla.'
};

app.use('/api', async (req, res, next) => {
    try {
        if (req.path === '/health') return next();
        const auth = req.headers.authorization || '';
        const tk = verificarToken(auth.startsWith('Bearer ') ? auth.slice(7) : '');
        if (!tk) return res.status(401).json({ error: 'Iniciá sesión de nuevo.', codigo: 'TOKEN' });
        const uid = tk.uid;

        // Las rutas /usuario/:id solo pueden ser del propio usuario
        const mu = req.path.match(/^\/usuario\/(\d+)(\/|$)/);
        if (mu && Number(mu[1]) !== uid) return res.status(403).json({ error: 'No permitido.' });

        // Tope de pedidos por usuario (frena abusos sin molestar el uso normal)
        const c = tocar('u:' + uid, 60 * 1000);
        if (c.n > 400) return res.status(429).json({ error: 'Demasiados pedidos. Esperá un momento.' });

        req.uid = uid; // a partir de acá, el único usuario válido es este

        // Sin gimnasio (o con el gimnasio desactivado) solo se puede ver el perfil e ingresar un código
        const esPerfil = req.method === 'GET' && req.path === `/usuario/${uid}`;
        const esUnirse = req.method === 'PUT' && req.path === `/usuario/${uid}/gimnasio`;
        // Derechos del titular y aceptación legal: siempre disponibles, aunque el gimnasio esté inactivo o haya baja
        const esDerecho = (req.method === 'PUT' && req.path === `/usuario/${uid}/aceptar-terminos`)
            || (req.method === 'GET' && req.path === `/usuario/${uid}/exportar`)
            || (req.method === 'POST' && req.path === `/usuario/${uid}/eliminar`);
        if (esPerfil) estadoCache.delete(uid);
        const info = await estadoDe(uid);
        // Usuario borrado, o sesión anterior a un cambio/reseteo de contraseña: hay que iniciar sesión de nuevo
        if (info === null || info.v !== tk.ver) return res.status(401).json({ error: 'Iniciá sesión de nuevo.', codigo: 'TOKEN' });
        // Con clave temporal solo se puede ver el perfil, cambiar la contraseña y ejercer los derechos
        const esCambioClave = req.method === 'PUT' && req.path === `/usuario/${uid}/password`;
        if (info.dc && !esPerfil && !esCambioClave && !esDerecho) {
            return res.status(403).json({ error: 'Tenés que elegir una contraseña nueva para continuar.', codigo: 'CAMBIAR_CLAVE' });
        }
        if (!esPerfil && !esUnirse && !esDerecho && !esCambioClave) {
            if (info.e !== 'OK') return res.status(403).json({ error: MENSAJES_GYM[info.e], codigo: info.e });
        }
        next();
    } catch (err) {
        falla(res, err, 'Error de servidor');
    }
});

// ==========================================
// ALIMENTOS (Open Food Facts + tu tabla)
// Sin duplicados: índice único por código de barras y por nombre.
// ==========================================
const offCache = new Map(); // búsqueda -> hora de la última consulta
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

async function traerDeOpenFoodFacts(texto) {
    const clave = texto.toLowerCase();
    const ultima = offCache.get(clave);
    if (ultima && Date.now() - ultima < 6 * 60 * 60 * 1000) return; // ya se consultó hace poco
    offCache.set(clave, Date.now());
    if (offCache.size > 500) offCache.delete(offCache.keys().next().value);

    const url = 'https://world.openfoodfacts.org/cgi/search.pl?action=process&json=1&page_size=20'
        + '&search_simple=1&tagtype_0=countries&tag_contains_0=contains&tag_0=argentina'
        + '&fields=code,product_name,brands,nutriments'
        + '&search_terms=' + encodeURIComponent(texto);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
        const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'RUKO-App/1.0 (contacto: app-ruko.onrender.com)' } });
        if (!r.ok) return;
        const data = await r.json();
        for (const p of (data.products || [])) {
            const n = p.nutriments || {};
            const kcal = num(n['energy-kcal_100g']);
            const prot = num(n['proteins_100g']);
            const carb = num(n['carbohydrates_100g']);
            const gras = num(n['fat_100g']);
            const nombreBase = (p.product_name || '').trim();
            // Solo productos con datos completos y coherentes
            if (!p.code || !nombreBase || kcal === null || prot === null || carb === null || gras === null) continue;
            if (kcal < 0 || kcal > 900 || prot > 100 || carb > 100 || gras > 100 || prot + carb + gras > 105) continue;
            const marca = (p.brands || '').split(',')[0].trim();
            const nombre = (marca && !nombreBase.toLowerCase().includes(marca.toLowerCase()) ? `${nombreBase} (${marca})` : nombreBase).slice(0, 120);
            await pool.query(
                `INSERT INTO Alimentos (Nombre, Calorias, Proteinas, Carbohidratos, Grasas, Codigo, Marca, Fuente)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'openfoodfacts')
                 ON CONFLICT DO NOTHING`,
                [nombre, Math.round(kcal), prot, carb, gras, String(p.code), marca || null]
            );
        }
    } catch (e) {
        console.error('Open Food Facts no respondió:', e.message);
    } finally {
        clearTimeout(timer);
    }
}

app.get('/api/alimentos', async (req, res) => {
    try {
        const texto = String(req.query.buscar || '').trim().slice(0, 60);
        const palabras = texto.split(/\s+/).filter(Boolean).slice(0, 6);
        const params = palabras.length ? palabras.map(w => `%${escaparLike(w)}%`) : ['%'];
        const where = params.map((_, i) => `Nombre ILIKE $${i + 1}`).join(' AND ');
        const sql = `SELECT * FROM Alimentos WHERE ${where} ORDER BY LENGTH(Nombre) ASC, Nombre ASC LIMIT 60`;
        let resultado = await pool.query(sql, params);
        // Si hay pocos resultados propios, se completa con productos de marca
        if (texto.length >= 3 && resultado.rows.length < 8) {
            await traerDeOpenFoodFacts(texto);
            resultado = await pool.query(sql, params);
        }
        res.json(resultado.rows);
    } catch (error) {
        falla(res, error, 'Error al buscar alimentos');
    }
});

// ==========================================
// RUTINAS Y ASISTENCIA
// ==========================================
app.get('/api/rutinas', async (req, res) => {
    try {
        const r = await pool.query('SELECT * FROM RutinasEntrenamiento WHERE UsuarioId = $1', [req.uid]);
        res.json(r.rows);
    } catch (error) {
        falla(res, error, 'Error al leer las rutinas');
    }
});

app.post('/api/rutinas', async (req, res) => {
    try {
        const { diaSemana, ejercicio, setsJson } = req.body;
        const dia = entero(diaSemana, 1, 14);
        if (dia === null || !esTexto(ejercicio, 1, 150) || !setsValidos(setsJson)) {
            return res.status(400).json({ error: 'Datos inválidos' });
        }
        await pool.query(
            'INSERT INTO RutinasEntrenamiento (UsuarioId, DiaSemana, NombreEjercicio, SetsJson) VALUES ($1, $2, $3, $4)',
            [req.uid, dia, ejercicio.trim(), setsJson]
        );
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al guardar el ejercicio');
    }
});

// Agregar varios ejercicios de una vez (rutinas listas / duplicar día)
app.post('/api/rutinas/lote', async (req, res) => {
    const items = req.body.items;
    if (!Array.isArray(items) || items.length === 0 || items.length > 200) return res.status(400).json({ error: 'Datos inválidos' });
    const limpios = [];
    for (const it of items) {
        const dia = it ? entero(it.diaSemana, 1, 14) : null;
        if (dia === null || !esTexto(it.ejercicio, 1, 150) || !setsValidos(it.setsJson)) return res.status(400).json({ error: 'Datos inválidos' });
        limpios.push([req.uid, dia, it.ejercicio.trim(), it.setsJson]);
    }
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        for (const v of limpios) {
            await client.query('INSERT INTO RutinasEntrenamiento (UsuarioId, DiaSemana, NombreEjercicio, SetsJson) VALUES ($1, $2, $3, $4)', v);
        }
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        falla(res, error, 'Error al guardar la rutina');
    } finally {
        if (client) client.release();
    }
});

// Eliminar un día completo: borra sus ejercicios y corre los días siguientes hacia atrás
app.delete('/api/rutinas/dia', async (req, res) => {
    const dia = entero(req.query.dia, 1, 14);
    if (dia === null) return res.status(400).json({ error: 'Faltan datos' });
    let client;
    try {
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query('DELETE FROM RutinasEntrenamiento WHERE UsuarioId = $1 AND DiaSemana = $2', [req.uid, dia]);
        await client.query('UPDATE RutinasEntrenamiento SET DiaSemana = DiaSemana - 1 WHERE UsuarioId = $1 AND DiaSemana > $2', [req.uid, dia]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        falla(res, error, 'Error al eliminar el día');
    } finally {
        if (client) client.release();
    }
});

app.put('/api/rutinas/:id', async (req, res) => {
    try {
        const id = entero(req.params.id, 1, 2147483647);
        if (id === null || !setsValidos(req.body.setsJson)) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query('UPDATE RutinasEntrenamiento SET SetsJson = $1 WHERE Id = $2 AND UsuarioId = $3', [req.body.setsJson, id, req.uid]);
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al actualizar el ejercicio');
    }
});

app.delete('/api/rutinas/:id', async (req, res) => {
    try {
        const id = entero(req.params.id, 1, 2147483647);
        if (id === null) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query('DELETE FROM RutinasEntrenamiento WHERE Id = $1 AND UsuarioId = $2', [id, req.uid]);
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al eliminar el ejercicio');
    }
});

app.get('/api/asistencia', async (req, res) => {
    try {
        const r = await pool.query("SELECT UsuarioId, TO_CHAR(Fecha::date, 'YYYY-MM-DD') AS fecha, Asistio FROM AsistenciaGimnasio WHERE UsuarioId = $1", [req.uid]);
        res.json(r.rows);
    } catch (error) {
        falla(res, error, 'Error al leer la asistencia');
    }
});

app.post('/api/asistencia', async (req, res) => {
    try {
        const { fecha, asistio } = req.body;
        if (!fechaValida(fecha) || typeof asistio !== 'boolean') return res.status(400).json({ error: 'Datos inválidos' });
        if (asistio) {
            await pool.query(`
                INSERT INTO AsistenciaGimnasio (UsuarioId, Fecha, Asistio)
                VALUES ($1, $2, TRUE)
                ON CONFLICT (UsuarioId, Fecha) DO UPDATE SET Asistio = TRUE
            `, [req.uid, fecha]);
        } else {
            await pool.query('DELETE FROM AsistenciaGimnasio WHERE UsuarioId = $1 AND Fecha = $2', [req.uid, fecha]);
        }
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al actualizar la asistencia');
    }
});

// ==========================================
// PERFIL
// ==========================================
app.get('/api/usuario/:id', async (req, res) => {
    try {
        const r = await pool.query('SELECT ' + COLUMNAS_USUARIO + ' FROM Usuarios WHERE Id = $1', [req.uid]);
        if (r.rows.length === 0) return res.status(401).json({ error: 'Iniciá sesión de nuevo.', codigo: 'TOKEN' });
        res.json({ success: true, usuario: normalizarUsuario(r.rows[0]) });
    } catch (error) {
        falla(res, error, 'Error al leer el usuario');
    }
});

app.put('/api/usuario/:id', async (req, res) => {
    try {
        const peso = numEntre(req.body.peso, 20, 400);
        const altura = numEntre(req.body.altura, 80, 260);
        const edad = numEntre(req.body.edad, 10, 100);
        const actividad = numEntre(req.body.actividad, 1, 2.5);
        const objetivo = OBJETIVOS.includes(req.body.objetivo) ? req.body.objetivo : null;
        if (peso === null || altura === null || edad === null || actividad === null || objetivo === null) {
            return res.status(400).json({ error: 'Revisá los datos: peso, altura, edad, actividad u objetivo no son válidos.' });
        }
        await pool.query(
            'UPDATE Usuarios SET Peso = $1, Altura = $2, Edad = $3, Actividad = $4, Objetivo = $5 WHERE Id = $6',
            [peso, altura, edad, actividad, objetivo, req.uid]
        );
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al actualizar el perfil del usuario');
    }
});

app.put('/api/usuario/:id/gimnasio', async (req, res) => {
    try {
        if (codigosBloqueado(req.ip)) return res.status(429).json({ error: 'Demasiados códigos incorrectos. Probá más tarde.' });
        const cod = normalizarCodigo(req.body.codigo);
        const gimnasio = cod ? await buscarGimnasio(cod) : null;
        if (!gimnasio) {
            tocar('cod:' + req.ip, VENTANA_CODIGO);
            return res.status(400).json({ error: 'Código de gimnasio inválido.' });
        }
        // Solo se puede ingresar un código si todavía no se pertenece a ningún gimnasio
        const u = await pool.query('UPDATE Usuarios SET GimnasioId = $1 WHERE Id = $2 AND GimnasioId IS NULL', [gimnasio.id, req.uid]);
        estadoCache.delete(req.uid);
        if (u.rowCount === 0) return res.status(400).json({ error: 'Ya pertenecés a un gimnasio.' });
        const r = await pool.query('SELECT ' + COLUMNAS_USUARIO + ' FROM Usuarios WHERE Id = $1', [req.uid]);
        res.json({ success: true, usuario: normalizarUsuario(r.rows[0]) });
    } catch (error) {
        falla(res, error, 'No se pudo unir al gimnasio');
    }
});

// ------------------------------------------
// Aceptación legal, descarga de datos y eliminación de cuenta (derechos del titular, Ley 25.326)
// ------------------------------------------
app.put('/api/usuario/:id/aceptar-terminos', async (req, res) => {
    try {
        if (!aceptoLegal(req.body)) return res.status(400).json({ error: 'Tenés que aceptar los Términos, la Política de privacidad y dar tu consentimiento. Si ya los aceptaste, recargá la página.' });
        await pool.query('UPDATE Usuarios SET AceptoVersion = $1, AceptoEn = now() WHERE Id = $2', [LEGAL_VERSION, req.uid]);
        estadoCache.delete(req.uid);
        res.json({ success: true });
    } catch (error) { falla(res, error, 'No se pudo guardar la aceptación'); }
});

app.get('/api/usuario/:id/exportar', async (req, res) => {
    try {
        const clave = 'exp:' + req.uid;
        const c = tocar(clave, 60 * 60 * 1000);
        if (c.n > 10) return res.status(429).json({ error: 'Descargaste tus datos muchas veces. Probá más tarde.' });
        const q = (sql) => pool.query(sql, [req.uid]).then(r => r.rows);
        const [u, rutinas, asistencia, consumo, historial, plantillas] = await Promise.all([
            pool.query('SELECT ' + COLUMNAS_USUARIO + ' FROM Usuarios WHERE Id = $1', [req.uid]),
            q('SELECT DiaSemana, NombreEjercicio, SetsJson FROM RutinasEntrenamiento WHERE UsuarioId = $1 ORDER BY DiaSemana, Id'),
            q('SELECT to_char(Fecha, \'YYYY-MM-DD\') AS Fecha, Asistio FROM AsistenciaGimnasio WHERE UsuarioId = $1 ORDER BY Fecha'),
            q('SELECT to_char(Fecha, \'YYYY-MM-DD\') AS Fecha, Nombre, MedidaTexto, Calorias, Proteinas, Carbohidratos, Grasas FROM ConsumoNutricional WHERE UsuarioId = $1 ORDER BY Fecha, Id'),
            q('SELECT to_char(Fecha, \'YYYY-MM-DD\') AS Fecha, Ejercicio, PesoMaximo FROM HistorialCargas WHERE UsuarioId = $1 ORDER BY Fecha'),
            q('SELECT Nombre, Dias FROM PlantillasRutina WHERE UsuarioId = $1 ORDER BY Id')
        ]);
        if (!u.rows[0]) return res.status(401).json({ error: 'Iniciá sesión de nuevo.', codigo: 'TOKEN' });
        const p = normalizarUsuario(u.rows[0]);
        res.json({
            generadoEn: new Date().toISOString(),
            version: LEGAL_VERSION,
            perfil: { nombre: p.nombre, peso: p.peso, altura: p.altura, edad: p.edad, actividad: p.actividad, objetivo: p.objetivo, rol: p.rol, gimnasio: p.gimnasio ? p.gimnasio.nombre : null, cuotaHasta: p.cuotaHasta, baja: p.baja, tieneFoto: !!p.foto },
            rutinas, asistencia, consumo, historialCargas: historial,
            rutinasGuardadas: plantillas.map(x => ({ nombre: x.nombre || x.Nombre, dias: JSON.parse(x.dias || x.Dias) }))
        });
    } catch (error) { falla(res, error, 'No se pudieron preparar tus datos'); }
});

app.post('/api/usuario/:id/eliminar', async (req, res) => {
    let client;
    try {
        const clave = 'del:' + req.uid;
        const c = consultar(clave);
        if (c && c.n >= 5) return res.status(429).json({ error: 'Demasiados intentos. Probá más tarde.' });
        const password = typeof req.body.password === 'string' ? req.body.password : '';
        const r = await pool.query('SELECT Password, Rol FROM Usuarios WHERE Id = $1', [req.uid]);
        if (!r.rows[0]) return res.status(401).json({ error: 'Iniciá sesión de nuevo.', codigo: 'TOKEN' });
        const ok = password.length > 0 && password.length <= 200 && await bcrypt.compare(password, r.rows[0].password || r.rows[0].Password);
        if (!ok) { tocar(clave, VENTANA_LOGIN); return res.status(400).json({ error: 'Contraseña incorrecta.' }); }
        if ((r.rows[0].rol || r.rows[0].Rol) === 'dueno') {
            return res.status(400).json({ error: 'Las cuentas de dueño de gimnasio no se eliminan desde la app. Escribinos a ' + CONTACTO + '.' });
        }
        client = await pool.connect();
        await client.query('BEGIN');
        for (const t of ['RutinasEntrenamiento', 'AsistenciaGimnasio', 'ConsumoNutricional', 'HistorialCargas', 'PlantillasRutina']) {
            await client.query('DELETE FROM ' + t + ' WHERE UsuarioId = $1', [req.uid]);
        }
        await client.query('UPDATE Usuarios SET ProfesorId = NULL WHERE ProfesorId = $1', [req.uid]);
        await client.query('DELETE FROM Usuarios WHERE Id = $1', [req.uid]);
        await client.query('COMMIT');
        estadoCache.delete(req.uid);
        limpiar(clave);
        res.json({ success: true });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        falla(res, error, 'No se pudo eliminar la cuenta');
    } finally { if (client) client.release(); }
});

app.put('/api/usuario/:id/password', async (req, res) => {
    try {
        const { actual, nueva } = req.body;
        if (typeof nueva !== 'string' || nueva.length < 6 || nueva.length > 64) {
            return res.status(400).json({ error: 'La nueva contraseña debe tener entre 6 y 64 caracteres.' });
        }
        const kPw = 'pw:' + req.uid;
        const b = consultar(kPw);
        if (b && b.n >= 5) return res.status(429).json({ error: 'Demasiados intentos. Esperá unos minutos.' });

        const r = await pool.query('SELECT Password FROM Usuarios WHERE Id = $1', [req.uid]);
        if (r.rows.length === 0) return res.status(404).json({ error: 'Usuario no encontrado.' });

        const stored = r.rows[0].password || r.rows[0].Password;
        const ok = isHash(stored) ? await bcrypt.compare(String(actual || ''), stored) : false;
        if (!ok) {
            tocar(kPw, VENTANA_LOGIN);
            return res.status(401).json({ error: 'La contraseña actual es incorrecta.' });
        }
        limpiar(kPw);

        const hash = await bcrypt.hash(nueva, 10);
        const up = await pool.query('UPDATE Usuarios SET Password = $1, TokenVer = TokenVer + 1, DebeCambiarClave = false WHERE Id = $2 RETURNING TokenVer', [hash, req.uid]);
        estadoCache.delete(req.uid);
        // Las demás sesiones abiertas dejan de valer; este dispositivo recibe un token nuevo
        res.json({ success: true, token: firmarToken(req.uid, up.rows[0].tokenver) });
    } catch (error) {
        falla(res, error, 'Error al cambiar la contraseña');
    }
});

app.put('/api/usuario/:id/foto', async (req, res) => {
    try {
        const { foto } = req.body;
        if (typeof foto !== 'string' || foto.length > 500000 || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(foto)) {
            return res.status(400).json({ error: 'Imagen inválida o demasiado grande.' });
        }
        await pool.query('UPDATE Usuarios SET Foto = $1 WHERE Id = $2', [foto, req.uid]);
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al guardar la foto');
    }
});

app.get('/api/usuario/:id/config', async (req, res) => {
    try {
        const r = await pool.query('SELECT Config FROM Usuarios WHERE Id = $1', [req.uid]);
        let cfg = {};
        const raw = r.rows[0] && (r.rows[0].config || r.rows[0].Config);
        if (raw) { try { cfg = JSON.parse(raw); } catch (e) { cfg = {}; } }
        res.json({ config: cfg });
    } catch (error) {
        falla(res, error, 'Error al leer la configuración');
    }
});

app.put('/api/usuario/:id/config', async (req, res) => {
    try {
        const { config } = req.body;
        if (!config || typeof config !== 'object' || Array.isArray(config)) {
            return res.status(400).json({ error: 'Configuración inválida.' });
        }
        const texto = JSON.stringify(config);
        if (texto.length > 100000) return res.status(400).json({ error: 'Configuración demasiado grande.' });
        await pool.query('UPDATE Usuarios SET Config = $1 WHERE Id = $2', [texto, req.uid]);
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al guardar la configuración');
    }
});

// ==========================================
// CONSUMO NUTRICIONAL
// ==========================================
app.get('/api/consumo', async (req, res) => {
    try {
        const { fecha } = req.query;
        if (!fechaValida(fecha)) return res.json([]);
        const r = await pool.query('SELECT * FROM ConsumoNutricional WHERE UsuarioId = $1 AND Fecha = $2', [req.uid, fecha]);
        res.json(r.rows);
    } catch (error) {
        falla(res, error, 'Error al obtener el consumo nutricional');
    }
});

app.post('/api/consumo', async (req, res) => {
    try {
        const { fecha, nombre, medidaTexto } = req.body;
        const calorias = numEntre(req.body.calorias, 0, 20000);
        const proteinas = numEntre(req.body.proteinas, 0, 5000);
        const carbohidratos = numEntre(req.body.carbohidratos, 0, 5000);
        const grasas = numEntre(req.body.grasas, 0, 5000);
        if (!fechaValida(fecha) || !esTexto(nombre, 1, 150) || !esTexto(String(medidaTexto || ''), 0, 120)
            || calorias === null || proteinas === null || carbohidratos === null || grasas === null) {
            return res.status(400).json({ error: 'Datos inválidos' });
        }
        await pool.query(
            'INSERT INTO ConsumoNutricional (UsuarioId, Fecha, Nombre, MedidaTexto, Calorias, Proteinas, Carbohidratos, Grasas) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
            [req.uid, fecha, nombre.trim(), String(medidaTexto || ''), calorias, proteinas, carbohidratos, grasas]
        );
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al guardar el alimento consumido');
    }
});

app.delete('/api/consumo/:id', async (req, res) => {
    try {
        const id = entero(req.params.id, 1, 2147483647);
        if (id === null) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query('DELETE FROM ConsumoNutricional WHERE Id = $1 AND UsuarioId = $2', [id, req.uid]);
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al eliminar el alimento consumido');
    }
});

// ==========================================
// HISTORIAL DE CARGAS
// ==========================================
app.get('/api/historial-cargas', async (req, res) => {
    try {
        const { ejercicio } = req.query;
        if (!esTexto(ejercicio, 1, 150)) return res.json([]);
        const r = await pool.query(
            "SELECT TO_CHAR(Fecha::date, 'YYYY-MM-DD') AS fecha, PesoMaximo FROM HistorialCargas WHERE UsuarioId = $1 AND Ejercicio = $2 ORDER BY fecha ASC",
            [req.uid, ejercicio]
        );
        res.json(r.rows);
    } catch (error) {
        falla(res, error, 'Error al obtener el historial de cargas');
    }
});

app.post('/api/historial-cargas', async (req, res) => {
    try {
        const { fecha, ejercicio } = req.body;
        const pesoMaximo = numEntre(req.body.pesoMaximo, 0, 1000);
        if (!fechaValida(fecha) || !esTexto(ejercicio, 1, 150) || pesoMaximo === null) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query(`
            INSERT INTO HistorialCargas (UsuarioId, Fecha, Ejercicio, PesoMaximo)
            VALUES ($1, $2, $3, $4)
            ON CONFLICT (UsuarioId, Fecha, Ejercicio) DO UPDATE SET PesoMaximo = $4
        `, [req.uid, fecha, ejercicio.trim(), pesoMaximo]);
        res.json({ success: true });
    } catch (error) {
        falla(res, error, 'Error al guardar el historial de cargas');
    }
});

// ==========================================
// PANEL DEL GIMNASIO (dueño y profesores)
// ==========================================
const rolDe = async (uid) => {
    const r = await pool.query('SELECT Rol, GimnasioId FROM Usuarios WHERE Id = $1', [uid]);
    const x = r.rows[0];
    return x ? { rol: x.rol || x.Rol, gid: x.gimnasioid || x.GimnasioId } : null;
};
// Deja pasar solo a quien tenga alguno de esos roles dentro de su gimnasio
const soloRol = (...roles) => async (req, res, next) => {
    try {
        const c = await rolDe(req.uid);
        if (!c || !c.gid || !roles.includes(c.rol)) return res.status(403).json({ error: 'No permitido.' });
        req.gid = c.gid; req.rol = c.rol;
        next();
    } catch (err) { falla(res, err, 'Error de servidor'); }
};
const miembroDeMiGimnasio = async (req, idTexto) => {
    const id = entero(idTexto, 1, 2147483647);
    if (id === null) return null;
    const r = await pool.query('SELECT Id, Rol FROM Usuarios WHERE Id = $1 AND GimnasioId = $2', [id, req.gid]);
    return r.rows[0] ? { id: r.rows[0].id || r.rows[0].Id, rol: r.rows[0].rol || r.rows[0].Rol } : null;
};

// El profesor edita solo a sus alumnos asignados; el dueño, a cualquier alumno de su gimnasio
const alumnoEditable = async (req, idTexto) => {
    const id = entero(idTexto, 1, 2147483647);
    if (id === null) return null;
    const r = await pool.query('SELECT Id, Rol, ProfesorId FROM Usuarios WHERE Id = $1 AND GimnasioId = $2', [id, req.gid]);
    const u = r.rows[0];
    if (!u || (u.rol || u.Rol) !== 'alumno') return null;
    if (req.rol === 'profesor' && Number(u.profesorid || u.ProfesorId) !== Number(req.uid)) return null;
    return id;
};
const sinPermiso = (res) => res.status(404).json({ error: 'Alumno no encontrado.' });

app.get('/api/gimnasio/alumnos/:id/rutinas', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const id = await alumnoEditable(req, req.params.id);
        if (!id) return sinPermiso(res);
        const r = await pool.query('SELECT Id, DiaSemana, NombreEjercicio, SetsJson, CreadaPor FROM RutinasEntrenamiento WHERE UsuarioId = $1 ORDER BY DiaSemana, Id', [id]);
        res.json(r.rows);
    } catch (error) { falla(res, error, 'Error al leer las rutinas'); }
});

app.post('/api/gimnasio/alumnos/:id/rutinas', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const id = await alumnoEditable(req, req.params.id);
        if (!id) return sinPermiso(res);
        const { diaSemana, ejercicio, setsJson } = req.body;
        const dia = entero(diaSemana, 1, 14);
        if (dia === null || !esTexto(ejercicio, 1, 150) || !setsValidos(setsJson)) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query('INSERT INTO RutinasEntrenamiento (UsuarioId, DiaSemana, NombreEjercicio, SetsJson, CreadaPor) VALUES ($1, $2, $3, $4, $5)', [id, dia, ejercicio.trim(), setsJson, req.uid]);
        res.json({ success: true });
    } catch (error) { falla(res, error, 'Error al guardar el ejercicio'); }
});

app.delete('/api/gimnasio/alumnos/:id/rutinas/dia', soloRol('dueno', 'profesor'), async (req, res) => {
    const dia = entero(req.query.dia, 1, 14);
    if (dia === null) return res.status(400).json({ error: 'Faltan datos' });
    let client;
    try {
        const id = await alumnoEditable(req, req.params.id);
        if (!id) return sinPermiso(res);
        client = await pool.connect();
        await client.query('BEGIN');
        await client.query('DELETE FROM RutinasEntrenamiento WHERE UsuarioId = $1 AND DiaSemana = $2', [id, dia]);
        await client.query('UPDATE RutinasEntrenamiento SET DiaSemana = DiaSemana - 1 WHERE UsuarioId = $1 AND DiaSemana > $2', [id, dia]);
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        falla(res, error, 'Error al eliminar el día');
    } finally { if (client) client.release(); }
});

app.put('/api/gimnasio/alumnos/:id/rutinas/:rid', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const id = await alumnoEditable(req, req.params.id);
        if (!id) return sinPermiso(res);
        const rid = entero(req.params.rid, 1, 2147483647);
        if (rid === null || !setsValidos(req.body.setsJson)) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query('UPDATE RutinasEntrenamiento SET SetsJson = $1 WHERE Id = $2 AND UsuarioId = $3', [req.body.setsJson, rid, id]);
        res.json({ success: true });
    } catch (error) { falla(res, error, 'Error al actualizar el ejercicio'); }
});

app.delete('/api/gimnasio/alumnos/:id/rutinas/:rid', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const id = await alumnoEditable(req, req.params.id);
        if (!id) return sinPermiso(res);
        const rid = entero(req.params.rid, 1, 2147483647);
        if (rid === null) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query('DELETE FROM RutinasEntrenamiento WHERE Id = $1 AND UsuarioId = $2', [rid, id]);
        res.json({ success: true });
    } catch (error) { falla(res, error, 'Error al eliminar el ejercicio'); }
});

// ------------------------------------------
// Rutinas armadas de cada profesor (plantillas)
// Dias = [ [ { ejercicio, sets:[{reps,weight}] }, ... ], ... ]  (un arreglo por día)
// ------------------------------------------
const MAX_PLANTILLAS = 30;
const limpiarDias = (dias) => {
    if (!Array.isArray(dias) || dias.length < 1 || dias.length > 14) return null;
    const out = [];
    for (const d of dias) {
        if (!Array.isArray(d) || d.length < 1 || d.length > 40) return null;
        const ejs = [];
        for (const e of d) {
            if (!e || !esTexto(e.ejercicio, 1, 150) || !Array.isArray(e.sets) || e.sets.length < 1 || e.sets.length > 20) return null;
            const sets = [];
            for (const st of e.sets) {
                const reps = Number(st && st.reps), weight = Number(st && st.weight);
                if (!Number.isFinite(reps) || reps < 0 || reps > 999 || !Number.isFinite(weight) || weight < 0 || weight > 2000) return null;
                sets.push({ reps, weight });
            }
            ejs.push({ ejercicio: e.ejercicio.trim(), sets });
        }
        out.push(ejs);
    }
    return out;
};
const filaPlantilla = (x) => ({ id: x.id || x.Id, nombre: x.nombre || x.Nombre, dias: JSON.parse(x.dias || x.Dias) });

app.get('/api/gimnasio/plantillas', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const r = await pool.query('SELECT Id, Nombre, Dias FROM PlantillasRutina WHERE UsuarioId = $1 ORDER BY Nombre ASC', [req.uid]);
        res.json(r.rows.map(filaPlantilla));
    } catch (error) { falla(res, error, 'Error al leer las rutinas'); }
});

app.post('/api/gimnasio/plantillas', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const dias = limpiarDias(req.body.dias);
        if (!esTexto(req.body.nombre, 1, 60) || !dias) return res.status(400).json({ error: 'Datos inválidos' });
        const c = await pool.query('SELECT COUNT(*) AS n FROM PlantillasRutina WHERE UsuarioId = $1', [req.uid]);
        if (Number(c.rows[0].n) >= MAX_PLANTILLAS) return res.status(400).json({ error: 'Llegaste al máximo de rutinas guardadas.' });
        const r = await pool.query('INSERT INTO PlantillasRutina (UsuarioId, Nombre, Dias) VALUES ($1, $2, $3) RETURNING Id', [req.uid, req.body.nombre.trim(), JSON.stringify(dias)]);
        res.json({ success: true, id: r.rows[0].id || r.rows[0].Id });
    } catch (error) { falla(res, error, 'Error al guardar la rutina'); }
});

app.put('/api/gimnasio/plantillas/:id', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const id = entero(req.params.id, 1, 2147483647);
        const dias = limpiarDias(req.body.dias);
        if (id === null || !esTexto(req.body.nombre, 1, 60) || !dias) return res.status(400).json({ error: 'Datos inválidos' });
        const r = await pool.query('UPDATE PlantillasRutina SET Nombre = $1, Dias = $2 WHERE Id = $3 AND UsuarioId = $4', [req.body.nombre.trim(), JSON.stringify(dias), id, req.uid]);
        if (!r.rowCount) return res.status(404).json({ error: 'Rutina no encontrada.' });
        res.json({ success: true });
    } catch (error) { falla(res, error, 'Error al guardar la rutina'); }
});

app.delete('/api/gimnasio/plantillas/:id', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const id = entero(req.params.id, 1, 2147483647);
        if (id === null) return res.status(400).json({ error: 'Datos inválidos' });
        await pool.query('DELETE FROM PlantillasRutina WHERE Id = $1 AND UsuarioId = $2', [id, req.uid]);
        res.json({ success: true });
    } catch (error) { falla(res, error, 'Error al eliminar la rutina'); }
});

// Asigna una de MIS rutinas a un alumno: reemplaza lo que tenía o se agrega al final
app.post('/api/gimnasio/alumnos/:id/asignar-plantilla', soloRol('dueno', 'profesor'), async (req, res) => {
    let client;
    try {
        const id = await alumnoEditable(req, req.params.id);
        if (!id) return sinPermiso(res);
        const pid = entero(req.body.plantillaId, 1, 2147483647);
        const modo = req.body.modo === 'agregar' ? 'agregar' : (req.body.modo === 'reemplazar' ? 'reemplazar' : null);
        if (pid === null || !modo) return res.status(400).json({ error: 'Datos inválidos' });
        const p = await pool.query('SELECT Dias FROM PlantillasRutina WHERE Id = $1 AND UsuarioId = $2', [pid, req.uid]);
        if (!p.rows[0]) return res.status(404).json({ error: 'Rutina no encontrada.' });
        const dias = JSON.parse(p.rows[0].dias || p.rows[0].Dias);
        client = await pool.connect();
        await client.query('BEGIN');
        let desde = 0;
        if (modo === 'reemplazar') {
            await client.query('DELETE FROM RutinasEntrenamiento WHERE UsuarioId = $1', [id]);
        } else {
            const m = await client.query('SELECT COALESCE(MAX(DiaSemana), 0) AS m FROM RutinasEntrenamiento WHERE UsuarioId = $1', [id]);
            desde = Number(m.rows[0].m);
        }
        if (desde + dias.length > 14) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Con esa rutina el alumno pasaría de 14 días. Reemplazá la actual.' }); }
        for (let i = 0; i < dias.length; i++) {
            for (const e of dias[i]) {
                await client.query('INSERT INTO RutinasEntrenamiento (UsuarioId, DiaSemana, NombreEjercicio, SetsJson, CreadaPor) VALUES ($1, $2, $3, $4, $5)',
                    [id, desde + i + 1, e.ejercicio, JSON.stringify(e.sets), req.uid]);
            }
        }
        await client.query('COMMIT');
        res.json({ success: true });
    } catch (error) {
        if (client) await client.query('ROLLBACK').catch(() => {});
        falla(res, error, 'Error al asignar la rutina');
    } finally { if (client) client.release(); }
});

app.get('/api/gimnasio/panel', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const g = await pool.query('SELECT Id, Nombre, DiasGracia FROM Gimnasios WHERE Id = $1', [req.gid]);
        const filtroProf = req.rol === 'profesor' ? ' AND u.ProfesorId = $2' : '';
        const params = req.rol === 'profesor' ? [req.gid, req.uid] : [req.gid];
        const r = await pool.query(
            'SELECT u.Id, u.Nombre, u.Rol, u.Baja, u.ProfesorId, p.Nombre AS ProfesorNombre, '
            + "to_char(u.CuotaHasta, 'YYYY-MM-DD') AS CuotaTxt, "
            + '(CASE WHEN u.CuotaHasta IS NULL THEN NULL ELSE (' + HOY_SQL + ' - u.CuotaHasta) END) AS Atraso, '
            + "(SELECT to_char(MAX(a.Fecha), 'YYYY-MM-DD') FROM AsistenciaGimnasio a WHERE a.UsuarioId = u.Id AND a.Asistio) AS Ultima, "
            + '(SELECT (' + HOY_SQL + ' - MAX(a.Fecha)) FROM AsistenciaGimnasio a WHERE a.UsuarioId = u.Id AND a.Asistio) AS DiasSin '
            + 'FROM Usuarios u LEFT JOIN Usuarios p ON p.Id = u.ProfesorId '
            + 'WHERE u.GimnasioId = $1' + filtroProf + " ORDER BY CASE u.Rol WHEN 'dueno' THEN 0 WHEN 'profesor' THEN 1 ELSE 2 END, u.Nombre ASC",
            params);
        const gracia = Number((g.rows[0] && (g.rows[0].diasgracia || g.rows[0].DiasGracia)) || 5);
        const miembros = r.rows.map((x) => {
            const atraso = x.atraso === null || x.atraso === undefined ? null : Number(x.atraso);
            let cuotaEstado = 'sin_fecha';
            if (atraso !== null) cuotaEstado = atraso <= 0 ? 'al_dia' : (atraso <= gracia ? 'gracia' : 'vencida');
            return {
                id: x.id, nombre: x.nombre, rol: x.rol, baja: !!x.baja,
                profesorId: x.profesorid || null, profesorNombre: x.profesornombre || null,
                cuotaHasta: x.cuotatxt || null, cuotaEstado,
                ultimaAsistencia: x.ultima || null, diasSinAsistir: x.diassin === null || x.diassin === undefined ? null : Number(x.diassin)
            };
        });
        res.json({ gimnasio: { id: g.rows[0].id, nombre: g.rows[0].nombre, diasGracia: gracia }, rol: req.rol, miembros });
    } catch (err) {
        falla(res, err, 'No se pudo cargar el panel');
    }
});

// Renovar la cuota: suma días desde hoy (o desde el vencimiento si todavía no venció), o fija una fecha
app.put('/api/gimnasio/miembros/:id/cuota', soloRol('dueno'), async (req, res) => {
    try {
        const m = await miembroDeMiGimnasio(req, req.params.id);
        if (!m || m.rol !== 'alumno') return res.status(404).json({ error: 'Alumno no encontrado.' });
        const { sumarDias, hasta } = req.body;
        if (sumarDias !== undefined) {
            const n = entero(sumarDias, 1, 400);
            if (n === null) return res.status(400).json({ error: 'Cantidad de días inválida.' });
            await pool.query('UPDATE Usuarios SET CuotaHasta = GREATEST(COALESCE(CuotaHasta, ' + HOY_SQL + '), ' + HOY_SQL + ') + $1::int WHERE Id = $2', [n, m.id]);
        } else if (hasta === null) {
            await pool.query('UPDATE Usuarios SET CuotaHasta = NULL WHERE Id = $1', [m.id]);
        } else if (fechaValida(hasta)) {
            await pool.query('UPDATE Usuarios SET CuotaHasta = $1::date WHERE Id = $2', [hasta, m.id]);
        } else {
            return res.status(400).json({ error: 'Fecha inválida.' });
        }
        estadoCache.delete(m.id);
        res.json({ success: true });
    } catch (err) { falla(res, err, 'No se pudo actualizar la cuota'); }
});

// Reseteo de contraseña por el gimnasio: genera una clave temporal que se muestra una sola vez
// y obliga al usuario a elegir una nueva al ingresar. El dueño puede resetear alumnos y profesores
// de su gimnasio; el profesor, solo a sus alumnos asignados.
const ALFABETO_CLAVE = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sin 0/O, 1/I/L para evitar confusiones
const claveTemporal = () => Array.from({ length: 8 }, () => ALFABETO_CLAVE[crypto.randomInt(ALFABETO_CLAVE.length)]).join('');
app.post('/api/gimnasio/miembros/:id/reset-clave', soloRol('dueno', 'profesor'), async (req, res) => {
    try {
        const k = tocar('rc:' + req.uid, 60 * 60 * 1000);
        if (k.n > 30) return res.status(429).json({ error: 'Demasiados reseteos. Esperá un rato.' });
        const id = entero(req.params.id, 1, 2147483647);
        if (id === null || id === req.uid) return res.status(404).json({ error: 'Miembro no encontrado.' });
        const r = await pool.query('SELECT Id, Rol, ProfesorId FROM Usuarios WHERE Id = $1 AND GimnasioId = $2', [id, req.gid]);
        const m = r.rows[0];
        const rolM = m ? (m.rol || m.Rol) : null;
        const permitido = m && ((req.rol === 'dueno' && (rolM === 'alumno' || rolM === 'profesor'))
            || (req.rol === 'profesor' && rolM === 'alumno' && Number(m.profesorid || m.ProfesorId) === Number(req.uid)));
        if (!permitido) return res.status(404).json({ error: 'Miembro no encontrado.' });
        const clave = claveTemporal();
        const hash = await bcrypt.hash(clave, 10);
        await pool.query('UPDATE Usuarios SET Password = $1, TokenVer = TokenVer + 1, DebeCambiarClave = true WHERE Id = $2', [hash, id]);
        estadoCache.delete(id);
        res.set('Cache-Control', 'no-store');
        res.json({ success: true, clave });
    } catch (err) { falla(res, err, 'No se pudo resetear la contraseña'); }
});

app.put('/api/gimnasio/miembros/:id/baja', soloRol('dueno'), async (req, res) => {
    try {
        const m = await miembroDeMiGimnasio(req, req.params.id);
        if (!m || m.rol === 'dueno' || m.id === req.uid) return res.status(404).json({ error: 'Miembro no encontrado.' });
        if (typeof req.body.baja !== 'boolean') return res.status(400).json({ error: 'Datos inválidos.' });
        await pool.query('UPDATE Usuarios SET Baja = $1 WHERE Id = $2', [req.body.baja, m.id]);
        estadoCache.delete(m.id);
        res.json({ success: true });
    } catch (err) { falla(res, err, 'No se pudo actualizar el acceso'); }
});

app.put('/api/gimnasio/miembros/:id/rol', soloRol('dueno'), async (req, res) => {
    try {
        const m = await miembroDeMiGimnasio(req, req.params.id);
        if (!m || m.rol === 'dueno' || m.id === req.uid) return res.status(404).json({ error: 'Miembro no encontrado.' });
        const rol = req.body.rol;
        if (rol !== 'profesor' && rol !== 'alumno') return res.status(400).json({ error: 'Rol inválido.' });
        await pool.query('UPDATE Usuarios SET Rol = $1 WHERE Id = $2', [rol, m.id]);
        if (rol === 'alumno') await pool.query('UPDATE Usuarios SET ProfesorId = NULL WHERE ProfesorId = $1', [m.id]); // ya no es profesor
        if (rol === 'profesor') await pool.query('UPDATE Usuarios SET ProfesorId = NULL WHERE Id = $1', [m.id]);
        estadoCache.delete(m.id);
        res.json({ success: true });
    } catch (err) { falla(res, err, 'No se pudo cambiar el rol'); }
});

app.put('/api/gimnasio/miembros/:id/profesor', soloRol('dueno'), async (req, res) => {
    try {
        const m = await miembroDeMiGimnasio(req, req.params.id);
        if (!m || m.rol !== 'alumno') return res.status(404).json({ error: 'Alumno no encontrado.' });
        let profId = null;
        if (req.body.profesorId !== null && req.body.profesorId !== undefined) {
            const p = await miembroDeMiGimnasio(req, req.body.profesorId);
            if (!p || (p.rol !== 'profesor' && p.rol !== 'dueno')) return res.status(400).json({ error: 'Profesor inválido.' });
            profId = p.id;
        }
        await pool.query('UPDATE Usuarios SET ProfesorId = $1 WHERE Id = $2', [profId, m.id]);
        res.json({ success: true });
    } catch (err) { falla(res, err, 'No se pudo asignar el profesor'); }
});

// Cualquier otra ruta de la API que no exista
app.use('/api', (req, res) => res.status(404).json({ error: 'No encontrado' }));

// ==========================================
// PÁGINA: se entrega SOLO index.html.
// (Antes se servía toda la carpeta y cualquiera podía descargar server.js, los .sql, etc.)
// ==========================================
const enviarApp = (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.sendFile(path.join(__dirname, 'index.html'));
};
app.get(['/', '/index.html'], enviarApp);
// Dato de contacto para quien encuentre una falla de seguridad (estándar RFC 9116)
app.get('/.well-known/security.txt', (req, res) => {
    res.type('text/plain').send(`Contact: mailto:${CONTACTO}\nPreferred-Languages: es, en\nExpires: 2027-12-31T23:59:59.000Z\n`);
});
app.use((req, res) => res.status(404).type('text/plain').send('No encontrado'));

// Errores de formato (JSON roto, cuerpo demasiado grande, etc.)
app.use((err, req, res, next) => {
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Datos demasiado grandes.' });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Datos inválidos.' });
    console.error('Error no controlado:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'Error de servidor' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`¡El motor de la app está encendido en el puerto ${PORT}! 🚀`);
});