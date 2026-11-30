'use strict';
require('dotenv').config();

const express    = require('express');
const crypto     = require('crypto');
const stripe     = require('stripe')(process.env.STRIPE_SECRET_KEY);
// Email via Gmail REST API (HTTPS uniquement — pas bloqué par Railway)
const path       = require('path');
const multer     = require('multer');
const upload     = multer({ storage: multer.memoryStorage(), limits: { fileSize: 6 * 1024 * 1024, files: 3 } });
const prisma     = require('./db');
const { Prisma } = require('@prisma/client');
const helmet          = require('helmet');
const rateLimit        = require('express-rate-limit');

// Messages d'erreur pour les journaux : jamais d'adresse e-mail, de numéro ni de contenu de requête (les erreurs de la base
// recopient les données envoyées) — seulement le code et la première ligne, tronquée.
const safeMsg = e => String((e && ((e.code ? e.code + ' ' : '') + (e.message || ''))) || e || '').trim().split('\n')[0]
  .replace(/[^\s@<>"']+@[^\s@<>"']+/g, '***@***').replace(/\+?\d[\d .-]{7,}\d/g, '***').slice(0, 200);

const app      = express();
const PORT     = process.env.PORT || 3000;

// Railway place le serveur derrière un proxy inverse : sans ce réglage,
// express-rate-limit (et tout code qui lit req.ip) verrait l'IP du proxy
// au lieu de celle du visiteur, et le rate limiting ne servirait à rien.
app.set('trust proxy', 1);


// ── Adresse canonique : https://www.reyce.fr ───────────────────
// Le domaine sans « www » et toute requête en HTTP simple sont renvoyés (301) vers l'adresse HTTPS avec www, chemin et
// paramètres de campagne conservés. Ne concerne que les pages (GET/HEAD) : jamais les appels d'API ni le webhook de paiement.
// (Le domaine sans www ne répond que si le DNS pointe vers ce serveur ou redirige vers www : voir la procédure chez le registrar.)
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const host  = String(req.headers['x-forwarded-host'] || req.headers.host || '').toLowerCase().split(':')[0];
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  if (host === 'reyce.fr' || (host === 'www.reyce.fr' && proto === 'http')) {
    // une seule redirection : l'ancienne adresse « .html » est aussi convertie en adresse propre
    let path = req.path;
    const m = /^\/([a-z0-9][a-z0-9-]*)\.html$/i.exec(path);
    if (path === '/index.html') path = '/';
    else if (m && CLEAN_PAGES.has(m[1].toLowerCase())) path = '/' + m[1].toLowerCase();
    const q = req.originalUrl.indexOf('?');
    return res.redirect(301, 'https://www.reyce.fr' + path + (q > -1 ? req.originalUrl.slice(q) : ''));
  }
  next();
});

// ── En-têtes de sécurité ──────────────────────────────────────
// CSP construite à partir de ce que le site charge réellement (vérifié dans
// les pages HTML) : polices hébergées sur le site, Google Tag Manager (script inline + son
// iframe noscript), et le JSON-LD inline présent sur presque toutes les
// pages. Aucun Stripe.js côté client : le paiement redirige vers une session
// Stripe créée côté serveur, donc rien à autoriser pour Stripe ici.
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // 'unsafe-inline' nécessaire pour le snippet GTM et le JSON-LD inline
      // présents sur les ~120 pages existantes — passer à des nonces
      // impliquerait de modifier chaque page, hors périmètre de ce lot.
      // Domaines exigés par Google pour GTM + GA4 + conversions Google Ads (guide CSP officiel
      // de Google Tag Platform), et par le pixel Meta s'il est activé un jour dans GTM.
      // Rien n'est chargé tant que la personne n'a pas accepté les cookies (voir js/reyce-consent.js).
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://www.googletagmanager.com', 'https://www.googleadservices.com', 'https://www.google.com', 'https://connect.facebook.net'],
      // Les gestionnaires onclick="…" de l'admin (et de quelques pages) sont du JavaScript en ligne, comme les
      // <script> déjà admis par scriptSrc : sans cette ligne, helmet les bloque (script-src-attr 'none') et
      // les boutons de l'espace d'administration ne répondent plus.
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", 'data:', 'https:'],
      connectSrc: ["'self'", 'https://www.googletagmanager.com', 'https://*.google-analytics.com', 'https://analytics.google.com',
        'https://*.google.com', 'https://*.google.fr', 'https://*.g.doubleclick.net', 'https://ad.doubleclick.net',
        'https://pagead2.googlesyndication.com', 'https://www.googleadservices.com',
        'https://www.facebook.com', 'https://connect.facebook.net'],
      frameSrc: ['https://www.googletagmanager.com'],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: [],
    },
  },
  // Désactivé : bloquerait le chargement de Google Fonts / GTM, qui n'envoient
  // pas les en-têtes CORP attendus par cette protection.
  crossOriginEmbedderPolicy: false,
}));

// ── Rate limiting ────────────────────────────────────────────
// Strict sur l'admin : ralentit un brute-force du token sans gêner un usage
// normal. Seules les requêtes refusées (token faux → 401, erreurs) sont comptées :
// un chargement du back-office envoie à lui seul 6 requêtes, qui épuisaient les
// 10 appels autorisés et bloquaient l'accès dès la deuxième ouverture.
const adminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de tentatives, réessayez plus tard.' },
});
// Plus large sur les endpoints publics : empêche le spam automatisé sans
// bloquer un client qui soumettrait le formulaire deux ou trois fois.
const publicLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de requêtes, réessayez plus tard.' },
});

// Formulaires qui envoient des e-mails : un visiteur normal en envoie un ou deux, pas dix.
const formLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de demandes envoyées. Réessayez dans un moment ou appelez-nous au 07 63 00 43 85.' },
});
// Création de réservation : empêche de bloquer tous les créneaux de l'atelier avec de fausses réservations.
const bookingLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de réservations depuis cette connexion. Appelez-nous au 07 63 00 43 85 pour réserver.' },
});

// Lectures publiques (créneaux, réservation, compte rendu, tarifs) : assez large pour le parcours de réservation
// (une semaine de créneaux = plusieurs appels), mais borné contre l'extraction automatisée.
const readLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Trop de requêtes, réessayez plus tard.' },
});
app.use(['/api/slots', '/api/booking', '/api/public', '/api/care'], readLimiter);
// Les réponses de l'API contiennent des données de clients : jamais mises en cache (navigateur ou intermédiaire).
app.use('/api', (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
// Fonctions du navigateur que le site n'utilise pas : refusées d'office.
app.use((req, res, next) => { res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()'); next(); });

// Toute route async qui rejette (ex. base de données injoignable) doit
// répondre 500 au client au lieu de crasher tout le process Node (rejet de
// promesse non capturé). On enveloppe automatiquement chaque handler async
// enregistré via app.get/post/put/patch/delete — aucune route à modifier
// une par une, aucun risque d'en oublier une nouvelle à l'avenir.
function ah(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
['get', 'post', 'put', 'patch', 'delete'].forEach(method => {
  const original = app[method].bind(app);
  app[method] = (routePath, ...handlers) => original(
    routePath,
    ...handlers.map(h => (h.constructor.name === 'AsyncFunction' ? ah(h) : h))
  );
});

// ============================================================
// Configuration des prestations
// ============================================================
// Grille tarifaire nettoyage : un prix explicite par (type × formule × gabarit),
// citadine/berline/suv/van — id "nettoyage-{int|ext|duo}-{formule}-{gabarit}".
// Les véhicules "sportive" (exception) ne sont pas dans cette grille : ils
// utilisent le tarif "-citadine" + le supplément GABARIT_SUPP_CENTS.sportive,
// appliqué au moment de la création de la session Stripe (inchangé).
const SERVICES = {
  // — Citadine —
  'nettoyage-int-confort-citadine':   { name: 'Nettoyage Intérieur — Confort (Citadine)', priceCents:  6900, depositCents: 4000, durationMin:  60, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-ext-confort-citadine':   { name: 'Nettoyage Extérieur — Confort (Citadine)', priceCents:  5900, depositCents: 4000, durationMin:  45, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-duo-confort-citadine':   { name: 'Nettoyage Intérieur + Extérieur — Confort (Citadine)', priceCents:  9900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-int-premium-citadine':   { name: 'Nettoyage Intérieur — Premium (Citadine)', priceCents: 12900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-ext-premium-citadine':   { name: 'Nettoyage Extérieur — Premium (Citadine)', priceCents: 10900, depositCents: 4000, durationMin:  75, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-duo-premium-citadine':   { name: 'Nettoyage Intérieur + Extérieur — Premium (Citadine)', priceCents: 19900, depositCents: 4000, durationMin: 150, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-int-experience-citadine':{ name: 'Nettoyage Intérieur — Expérience (Citadine)', priceCents: 21900, depositCents: 4000, durationMin: 240, slots: ['09:00'] },
  'nettoyage-ext-experience-citadine':{ name: 'Nettoyage Extérieur — Expérience (Citadine)', priceCents: 17900, depositCents: 4000, durationMin: 180, slots: ['09:00'] },
  'nettoyage-duo-experience-citadine':{ name: 'Nettoyage Intérieur + Extérieur — Expérience (Citadine)', priceCents: 34900, depositCents: 4000, durationMin: 480, slots: ['09:00'] },
  // — Berline —
  'nettoyage-int-confort-berline':    { name: 'Nettoyage Intérieur — Confort (Berline)', priceCents:  7900, depositCents: 4000, durationMin:  60, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-ext-confort-berline':    { name: 'Nettoyage Extérieur — Confort (Berline)', priceCents:  6900, depositCents: 4000, durationMin:  45, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-duo-confort-berline':    { name: 'Nettoyage Intérieur + Extérieur — Confort (Berline)', priceCents: 11900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-int-premium-berline':    { name: 'Nettoyage Intérieur — Premium (Berline)', priceCents: 14900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-ext-premium-berline':    { name: 'Nettoyage Extérieur — Premium (Berline)', priceCents: 11900, depositCents: 4000, durationMin:  75, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-duo-premium-berline':    { name: 'Nettoyage Intérieur + Extérieur — Premium (Berline)', priceCents: 21900, depositCents: 4000, durationMin: 150, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-int-experience-berline': { name: 'Nettoyage Intérieur — Expérience (Berline)', priceCents: 24900, depositCents: 4000, durationMin: 240, slots: ['09:00'] },
  'nettoyage-ext-experience-berline': { name: 'Nettoyage Extérieur — Expérience (Berline)', priceCents: 19900, depositCents: 4000, durationMin: 180, slots: ['09:00'] },
  'nettoyage-duo-experience-berline': { name: 'Nettoyage Intérieur + Extérieur — Expérience (Berline)', priceCents: 38900, depositCents: 4000, durationMin: 480, slots: ['09:00'] },
  // — SUV —
  'nettoyage-int-confort-suv':        { name: 'Nettoyage Intérieur — Confort (SUV)', priceCents:  8900, depositCents: 4000, durationMin:  60, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-ext-confort-suv':        { name: 'Nettoyage Extérieur — Confort (SUV)', priceCents:  7900, depositCents: 4000, durationMin:  45, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-duo-confort-suv':        { name: 'Nettoyage Intérieur + Extérieur — Confort (SUV)', priceCents: 13900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-int-premium-suv':        { name: 'Nettoyage Intérieur — Premium (SUV)', priceCents: 16900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-ext-premium-suv':        { name: 'Nettoyage Extérieur — Premium (SUV)', priceCents: 13900, depositCents: 4000, durationMin:  75, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-duo-premium-suv':        { name: 'Nettoyage Intérieur + Extérieur — Premium (SUV)', priceCents: 24900, depositCents: 4000, durationMin: 150, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-int-experience-suv':     { name: 'Nettoyage Intérieur — Expérience (SUV)', priceCents: 27900, depositCents: 4000, durationMin: 240, slots: ['09:00'] },
  'nettoyage-ext-experience-suv':     { name: 'Nettoyage Extérieur — Expérience (SUV)', priceCents: 21900, depositCents: 4000, durationMin: 180, slots: ['09:00'] },
  'nettoyage-duo-experience-suv':     { name: 'Nettoyage Intérieur + Extérieur — Expérience (SUV)', priceCents: 42900, depositCents: 4000, durationMin: 480, slots: ['09:00'] },
  // — Grand SUV —
  'nettoyage-int-confort-van':        { name: 'Nettoyage Intérieur — Confort (Grand SUV)', priceCents:  9900, depositCents: 4000, durationMin:  60, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-ext-confort-van':        { name: 'Nettoyage Extérieur — Confort (Grand SUV)', priceCents:  8900, depositCents: 4000, durationMin:  45, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-duo-confort-van':        { name: 'Nettoyage Intérieur + Extérieur — Confort (Grand SUV)', priceCents: 15900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:00', '14:00', '16:00'] },
  'nettoyage-int-premium-van':        { name: 'Nettoyage Intérieur — Premium (Grand SUV)', priceCents: 18900, depositCents: 4000, durationMin:  90, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-ext-premium-van':        { name: 'Nettoyage Extérieur — Premium (Grand SUV)', priceCents: 15900, depositCents: 4000, durationMin:  75, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-duo-premium-van':        { name: 'Nettoyage Intérieur + Extérieur — Premium (Grand SUV)', priceCents: 27900, depositCents: 4000, durationMin: 150, slots: ['09:00', '11:30', '14:00'] },
  'nettoyage-int-experience-van':     { name: 'Nettoyage Intérieur — Expérience (Grand SUV)', priceCents: 30900, depositCents: 4000, durationMin: 240, slots: ['09:00'] },
  'nettoyage-ext-experience-van':     { name: 'Nettoyage Extérieur — Expérience (Grand SUV)', priceCents: 23900, depositCents: 4000, durationMin: 180, slots: ['09:00'] },
  'nettoyage-duo-experience-van':     { name: 'Nettoyage Intérieur + Extérieur — Expérience (Grand SUV)', priceCents: 46900, depositCents: 4000, durationMin: 480, slots: ['09:00'] },

  // Car Staging : prestation sur devis (jamais réservée/payée directement ici),
  // le prix affiché au client est simplement centralisé ici + éditable dans
  // l'admin (onglet Prestations) au lieu d'être codé en dur côté front.
  'car-staging':                { name: 'Car Staging',                                   priceCents: 60000, depositCents: 0,    durationMin: 480, slots: [] }
};

// Catalogue "vivant" des prestations : les créneaux horaires (slots) restent
// définis en dur ici, mais nom/prix/acompte/durée/actif sont pilotables
// depuis l'admin (table Service) et prévalent sur les valeurs ci-dessus.
// Petit cache mémoire (30s) pour éviter une requête DB à chaque appel.
let serviceCatalogCache   = null;
let serviceCatalogCacheAt = 0;
async function getServiceCatalog(forceRefresh) {
  if (!forceRefresh && serviceCatalogCache && Date.now() - serviceCatalogCacheAt < 30000) {
    return serviceCatalogCache;
  }
  const rows = await prisma.service.findMany();
  const merged = {};
  for (const id of Object.keys(SERVICES)) {
    const dbRow = rows.find(r => r.id === id);
    merged[id] = {
      ...SERVICES[id],
      name:         dbRow?.name ?? SERVICES[id].name,
      priceCents:   dbRow?.priceCents ?? SERVICES[id].priceCents,
      depositCents: dbRow?.depositCents ?? SERVICES[id].depositCents,
      durationMin:  dbRow?.durationMin ?? SERVICES[id].durationMin,
      active:       dbRow ? dbRow.active : true
    };
  }
  serviceCatalogCache = merged;
  serviceCatalogCacheAt = Date.now();
  return merged;
}

// Supplément (en centimes) ajouté au prix de base selon le gabarit détecté du véhicule.
// Depuis la grille tarifaire par gabarit (citadine/berline/suv/van), le prix
// de chaque combinaison est déjà correct dans SERVICES — plus besoin de
// supplément pour ces 4 gabarits. Seuls "sportive" et "collection" (véhicules d'exception, voitures de collection,
// non concernés par la nouvelle grille) continue de se calculer sur la base
// citadine + ce supplément, inchangé.
const GABARIT_SUPP_CENTS = {
  citadine: 0,
  berline:  0,
  suv:      0,
  van:      0,
  sportive: 6000,
  collection: 6000   // voitures de collection (30/11/2026) : même règle que « sportive », à garder égal à js/reyce-booking-wizard.js
};

// Options nettoyage (poils, taches, ozone, cuir, phares, hydro) : catalogue
// faisant autorité pour le montant réellement facturé. Doit rester identique
// aux tarifs affichés dans js/reyce-booking-wizard.js (OPTIONS) — le serveur
// ne fait jamais confiance à un prix envoyé par le client, seulement à l'id.
const OPTIONS_CENTS = {
  poils:  3000,
  taches: 3000,
  ozone:  5000,
  cuir:   6000,
  phares: 8000,
  hydro:  8000
};

// Les options "ozone" et "cuir" sont déjà comprises dans la formule
// Expérience (intérieur ou complet) : son descriptif inclut le traitement à
// l'ozone et le soin complet des cuirs (dégraissage, nettoyage, nourrissage,
// protection). Elles ne sont donc jamais facturées par-dessus, même si un
// client contournait l'interface et les envoyait quand même. Miroir exact de
// la règle appliquée côté wizard (visibleOptions()).
function computeOptsCents(serviceId, opts) {
  if (!Array.isArray(opts) || !opts.length) return 0;
  const deepInterior = /^nettoyage-(int|duo)-experience-/.test(serviceId || '');
  const included = deepInterior ? ['ozone', 'cuir'] : [];
  let total = 0;
  for (const id of opts) {
    if (included.includes(id)) continue;
    if (Object.prototype.hasOwnProperty.call(OPTIONS_CENTS, id)) total += OPTIONS_CENTS[id];
  }
  return total;
}

// ============================================================
// Helpers — dates
// ============================================================
const MONTHS_FR = ['janvier','février','mars','avril','mai','juin',
                   'juillet','août','septembre','octobre','novembre','décembre'];
const DAYS_FR   = ['Dimanche','Lundi','Mardi','Mercredi','Jeudi','Vendredi','Samedi'];

function formatDate(dateStr) {
  if (!dateStr) return '—';
  const [y, m, d] = dateStr.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  return `${DAYS_FR[date.getDay()]} ${d} ${MONTHS_FR[m - 1]} ${y}`;
}

// ============================================================
// Helpers — réservations (base de données PostgreSQL via Prisma)
// ============================================================
// Le reste du fichier manipule les réservations sous la forme "plate"
// historique ({ sessionId, status, date, time, client:{...}, ... }) afin de
// ne rien changer au comportement existant. Ces helpers font la traduction
// entre cette forme et le modèle Appointment de la base.

function dateToStr(d) {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function strToDate(s) {
  return new Date(`${s}T00:00:00.000Z`);
}

function addMinutes(time, minutes) {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + minutes;
  const hh = Math.floor(((total % 1440) + 1440) % 1440 / 60);
  const mm = ((total % 60) + 60) % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

// ============================================================
// Horaires de réservation en ligne — source de vérité unique
// Ouverture du lundi au samedi, arrivées de 09:00 à 19:00, et chaque
// rendez-vous immobilise l'atelier pendant au moins 3 heures : aucun
// autre créneau ne peut être réservé sur cette plage, quelle que soit la
// prestation. Les prestations plus longues que 3 h (Expérience) bloquent
// leur durée réelle, sans quoi deux voitures se chevaucheraient.
// ============================================================
const OPEN_WEEKDAYS  = [1, 2, 3, 4, 5, 6]; // 0 = dimanche … 6 = samedi
const SLOT_FIRST_MIN = 9 * 60;          // 09:00
const SLOT_LAST_MIN  = 19 * 60;         // 19:00 (dernière arrivée)
const SLOT_STEP_MIN  = 60;
const MIN_BLOCK_MIN  = 180;             // 3 h réservées par rendez-vous

function timeToMin(time) {
  const [h, m] = String(time || '').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

function minToTime(total) {
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// Grille d'arrivées proposée chaque jour ouvré.
function slotGrid() {
  const out = [];
  for (let t = SLOT_FIRST_MIN; t <= SLOT_LAST_MIN; t += SLOT_STEP_MIN) out.push(minToTime(t));
  return out;
}

// Durée pendant laquelle un rendez-vous immobilise l'atelier.
function blockMinutes(serviceId) {
  const svc = SERVICES[serviceId];
  const own = svc ? (svc.durationMin || 0) + (svc.prepBufferMin || 0) + (svc.postBufferMin || 0) : 0;
  return Math.max(MIN_BLOCK_MIN, own);
}

// Le jour est-il ouvert à la réservation en ligne ?
function isOpenDay(dateStr) {
  const d = strToDate(dateStr);
  return OPEN_WEEKDAYS.includes(d.getUTCDay());
}

// Deux rendez-vous se chevauchent-ils ? (comparaison en minutes, sur le
// même jour — la grille ne propose jamais d'arrivée après 17:00.)
function overlaps(startA, blockA, startB, blockB) {
  const a = timeToMin(startA), b = timeToMin(startB);
  return a < b + blockB && b < a + blockA;
}

// Heure actuelle à Paris (le serveur tourne en UTC) : sert à retirer les créneaux déjà passés.
function parisNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date()).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, min: (+p.hour) * 60 + (+p.minute) };
}
// Un créneau est « passé » si son jour est révolu, ou s'il commence à l'heure actuelle ou avant (aujourd'hui).
function isSlotPast(dateStr, time) {
  const n = parisNow();
  return dateStr < n.ymd || (dateStr === n.ymd && timeToMin(time) <= n.min);
}

// Créneaux réellement réservables pour une prestation et une date donnée.
async function availableSlots(serviceId, dateStr) {
  let grid = slotGrid();
  const nowP = parisNow();
  if (dateStr < nowP.ymd) return { all: [], slots: [], closed: 'past' };
  if (!isOpenDay(dateStr)) return { all: grid, slots: [], closed: 'weekend' };

  const blocked = await readBlocked();
  if (blocked.dates.includes(dateStr)) return { all: grid, slots: [], closed: 'blocked' };

  // Aujourd'hui : on retire les arrivées déjà passées (il est 14 h → plus de créneau avant 14 h).
  if (dateStr === nowP.ymd) {
    grid = grid.filter(t => timeToMin(t) > nowP.min);
    if (!grid.length) return { all: [], slots: [], closed: 'late' };
  }

  // Toutes les réservations actives du jour, toutes prestations confondues :
  // l'atelier ne traite qu'un véhicule à la fois.
  const rows = await prisma.appointment.findMany({
    where: { date: strToDate(dateStr), status: { notIn: ['cancelled', 'no_show'] } },
    select: { startTime: true, serviceId: true }
  });

  const blockedSlots = blocked.slots[dateStr] || [];
  const wanted = blockMinutes(serviceId);

  const slots = grid.filter(slot => {
    if (blockedSlots.includes(slot)) return false;
    return !rows.some(r => overlaps(slot, wanted, r.startTime, blockMinutes(r.serviceId)));
  });

  return { all: grid, slots, closed: null };
}

// Statuts pilotables par l'admin (le statut "pending_payment" est interne,
// jamais exposé/settable depuis le dashboard : un rendez-vous n'existe pour
// l'admin qu'une fois le paiement confirmé par Stripe côté serveur).
const ADMIN_SETTABLE_STATUSES = ['confirmed', 'dropped_off', 'in_progress', 'final_check', 'ready', 'completed', 'cancelled', 'no_show'];

function toBooking(row) {
  return {
    sessionId:    row.stripeSessionId,
    status:       row.status,
    createdAt:    row.createdAt ? row.createdAt.toISOString() : null,
    paidAt:       row.paidAt ? row.paidAt.toISOString() : null,
    amountPaid:   row.amountPaidCents,
    totalCents:   row.totalCents,
    remainingCents: Math.max(0, row.totalCents - row.amountPaidCents),
    service:      row.serviceId,
    serviceName:  SERVICES[row.serviceId]?.name || row.serviceId,
    vehicleType:  row.vehicleCategory,
    vehicleModel: row.vehicleLabel,
    tintOption:   row.tintOption,
    date:         dateToStr(row.date),
    time:         row.startTime,
    endTime:      row.endTime,
    durationMin:  row.durationMin,
    paymentType:  row.paymentType,
    internalNotes: row.internalNotes,
    client: {
      firstName: row.guestFirstName,
      lastName:  row.guestLastName,
      email:     row.guestEmail,
      phone:     row.guestPhone,
      notes:     row.guestNotes
    }
  };
}

async function readBookings() {
  const rows = await prisma.appointment.findMany({
    where: { status: { not: 'pending_payment' } }
  });
  return rows.map(toBooking);
}

async function findBookingBySessionId(sessionId) {
  const row = await prisma.appointment.findUnique({ where: { stripeSessionId: sessionId } });
  return row ? toBooking(row) : null;
}

// ── Prestations manquantes en base ────────────────────────────
// Chaque rendez-vous référence une ligne de la table Service (clé étrangère). Le
// catalogue SERVICES ci-dessus contient les déclinaisons par gabarit
// (citadine, berline, suv, van) qui n'ont jamais été créées en base : sans cette
// ligne, l'enregistrement du rendez-vous est refusé par la base de données.
// On crée donc toute prestation absente (création seule, jamais de mise à jour :
// les réglages faits depuis l'admin sont conservés).
function serviceRowData(id) {
  const svc = SERVICES[id];
  const bookable = !!(svc.slots && svc.slots.length);
  return {
    id,
    name:          svc.name,
    category:      id.split('-')[0],
    durationMin:   svc.durationMin,
    priceCents:    svc.priceCents,
    depositCents:  svc.depositCents,
    active:        bookable,
    bookableOnline: bookable
  };
}
async function ensureServiceRow(id) {
  if (!SERVICES[id]) return;
  await prisma.service.upsert({ where: { id }, update: {}, create: serviceRowData(id) });
}
async function ensureAllServices() {
  const have = new Set((await prisma.service.findMany({ select: { id: true } })).map(r => r.id));
  const missing = Object.keys(SERVICES).filter(id => !have.has(id));
  if (!missing.length) return 0;
  await prisma.service.createMany({ data: missing.map(serviceRowData), skipDuplicates: true });
  return missing.length;
}

// Un vrai conflit de créneau se distingue d'une panne technique : seul le premier
// doit afficher « créneau déjà réservé ».
class SlotConflictError extends Error {}
function isSlotConflict(err) {
  return err instanceof SlotConflictError || (err && (err.code === 'P2034' || err.code === 'P2002'));
}

// Pose une réservation "en attente de paiement" avant la création de la
// session Stripe (créneau tenu / soft-hold). La contrainte EXCLUDE en base
// (voir migration 20260101000001_no_overlap_constraint) rejette toute
// tentative concurrente sur le même service/créneau, indépendamment de la
// vérification applicative déjà faite plus haut dans la route.
async function holdSlot({ service, svc, date, time, vehicleType, vehicleModel, tintOption, client, paymentType, totalCents, depositCents }) {
  const placeholder = `pending_${crypto.randomUUID()}`;
  await ensureServiceRow(service);
  const row = await prisma.appointment.create({
    data: {
      serviceId:       service,
      date:            strToDate(date),
      startTime:       time,
      endTime:         addMinutes(time, svc.durationMin),
      durationMin:     svc.durationMin,
      status:          'pending_payment',
      guestFirstName:  client.firstName,
      guestLastName:   client.lastName,
      guestEmail:      client.email,
      guestPhone:      client.phone,
      guestNotes:      client.notes || null,
      vehicleLabel:    vehicleModel || null,
      vehicleCategory: vehicleType || null,
      tintOption:      tintOption || null,
      totalCents,
      depositCents,
      paymentType:     paymentType || 'deposit',
      stripeSessionId: placeholder
    }
  });
  return row;
}

async function attachStripeSession(appointmentId, sessionId) {
  await prisma.appointment.update({
    where: { id: appointmentId },
    data:  { stripeSessionId: sessionId }
  });
}

async function releaseHold(appointmentId) {
  await prisma.appointment.delete({ where: { id: appointmentId } }).catch(() => {});
}

// Réservation directe, sans paiement en ligne (acompte/Stripe désactivés
// pour l'instant) : confirmée immédiatement, bloque le créneau tout de
// suite via la même contrainte que le flux Stripe.
async function createDirectBooking({ service, svc, date, time, vehicleType, vehicleModel, tintOption, client, totalCents }) {
  const localId = `local_${crypto.randomUUID()}`;
  const dateObj = strToDate(date);
  await ensureServiceRow(service);

  // Protection anti-double-réservation au niveau applicatif : une tentative
  // d'ajouter une contrainte unique en base (date + heure) a échoué en
  // production (Postgres 18, voir prisma/schema.prisma) et a bloqué le
  // démarrage du serveur — on ne la retente pas ici. À la place, on
  // vérifie dans la même transaction, sous isolation "serializable", qu'
  // aucune réservation active n'existe déjà sur ce créneau avant de créer
  // la nouvelle ligne : Postgres fait échouer l'une des deux transactions
  // concurrentes en cas de conflit, ce qui est rattrapé plus bas (409).
  const row = await prisma.$transaction(async (tx) => {
    // L'atelier ne traite qu'un véhicule à la fois : on refuse tout
    // chevauchement avec une réservation active du même jour, quelle que
    // soit la prestation (voir blockMinutes / overlaps).
    const sameDay = await tx.appointment.findMany({
      where: { date: dateObj, status: { notIn: ['cancelled', 'no_show'] } },
      select: { startTime: true, serviceId: true }
    });
    const wanted = blockMinutes(service);
    const conflict = sameDay.some(r => overlaps(time, wanted, r.startTime, blockMinutes(r.serviceId)));
    if (conflict) {
      throw new SlotConflictError('Créneau déjà réservé');
    }
    return tx.appointment.create({
      data: {
        serviceId:       service,
        date:            dateObj,
        startTime:       time,
        endTime:         addMinutes(time, svc.durationMin),
        durationMin:     svc.durationMin,
        status:          'confirmed',
        guestFirstName:  client.firstName,
        guestLastName:   client.lastName,
        guestEmail:      client.email,
        guestPhone:      client.phone,
        guestNotes:      client.notes || null,
        vehicleLabel:    vehicleModel || null,
        vehicleCategory: vehicleType || null,
        tintOption:      tintOption || null,
        totalCents,
        depositCents:    0,
        amountPaidCents: 0,
        paymentType:     'on_site',
        paidAt:          null,
        stripeSessionId: localId
      }
    });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  return row;
}

async function confirmPayment(sessionId, session) {
  const existing = await prisma.appointment.findUnique({ where: { stripeSessionId: sessionId } });
  if (existing) {
    return prisma.appointment.update({
      where: { stripeSessionId: sessionId },
      data: {
        status:              'confirmed',
        paidAt:              new Date(),
        amountPaidCents:     session.amount_total,
        stripePaymentStatus: session.payment_status
      }
    });
  }
  // Filet de sécurité : pas de ligne "en attente" trouvée (ne devrait pas
  // arriver en fonctionnement normal). On enregistre quand même le paiement
  // pour ne jamais perdre une réservation payée.
  const data = JSON.parse(session.metadata.bookingData);
  const svc  = SERVICES[data.service];
  return prisma.appointment.create({
    data: {
      serviceId:           data.service,
      date:                strToDate(data.date),
      startTime:           data.time,
      endTime:             addMinutes(data.time, svc.durationMin),
      durationMin:         svc.durationMin,
      status:              'confirmed',
      guestFirstName:      data.client.firstName,
      guestLastName:       data.client.lastName,
      guestEmail:          data.client.email,
      guestPhone:          data.client.phone,
      guestNotes:          data.client.notes || null,
      vehicleLabel:        data.vehicleModel || null,
      vehicleCategory:     data.vehicleType || null,
      tintOption:          data.tintOption || null,
      totalCents:          session.amount_total,
      depositCents:        svc.depositCents,
      amountPaidCents:     session.amount_total,
      paymentType:         data.paymentType || 'deposit',
      paidAt:              new Date(),
      stripeSessionId:     sessionId,
      stripePaymentStatus: session.payment_status
    }
  });
}

async function readBlocked() {
  const rows = await prisma.unavailability.findMany({ where: { source: 'manual' } });
  const dates = [];
  const slots = {};
  for (const r of rows) {
    const date = dateToStr(r.startDate);
    if (!r.startTime) {
      if (!dates.includes(date)) dates.push(date);
    } else {
      if (!slots[date]) slots[date] = [];
      if (!slots[date].includes(r.startTime)) slots[date].push(r.startTime);
    }
  }
  return { dates, slots };
}

async function blockDate(date) {
  const already = await prisma.unavailability.findFirst({
    where: { startDate: strToDate(date), endDate: strToDate(date), startTime: null }
  });
  if (already) return;
  await prisma.unavailability.create({
    data: { startDate: strToDate(date), endDate: strToDate(date), reason: 'Journée bloquée (admin)', source: 'manual' }
  });
}

async function unblockDate(date) {
  await prisma.unavailability.deleteMany({
    where: { startDate: strToDate(date), endDate: strToDate(date), startTime: null }
  });
}

async function blockSlot(date, time) {
  const already = await prisma.unavailability.findFirst({
    where: { startDate: strToDate(date), endDate: strToDate(date), startTime: time }
  });
  if (already) return;
  await prisma.unavailability.create({
    data: { startDate: strToDate(date), endDate: strToDate(date), startTime: time, endTime: time, reason: 'Créneau bloqué (admin)', source: 'manual' }
  });
}

async function unblockSlot(date, time) {
  await prisma.unavailability.deleteMany({
    where: { startDate: strToDate(date), endDate: strToDate(date), startTime: time }
  });
}

// Libère les créneaux "tenus" (pending_payment) dont le paiement Stripe a
// été abandonné ou a échoué — sans quoi un panier abandonné bloquerait le
// créneau indéfiniment.
const HOLD_TIMEOUT_MIN = 30;
async function cleanupAbandonedHolds() {
  try {
    const cutoff = new Date(Date.now() - HOLD_TIMEOUT_MIN * 60000);
    const { count } = await prisma.appointment.deleteMany({
      where: { status: 'pending_payment', createdAt: { lt: cutoff } }
    });
    if (count > 0) console.log(`[Holds] ${count} créneau(x) en attente expiré(s) libéré(s)`);
  } catch (err) {
    console.error('[Holds] Erreur nettoyage :', safeMsg(err));
  }
}
setInterval(cleanupAbandonedHolds, 5 * 60000);

// ============================================================
// Emails — Resend
// ============================================================

// ── Agenda : lien Google Agenda et fichier .ics ───────────────
// Les rendez-vous sont saisis à l'heure de Paris ; on convertit en UTC pour que le lien et le
// fichier .ics s'affichent à la bonne heure dans l'agenda du client, quel que soit son fuseau.
function parisToUtc(dateStr, timeStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const [hh, mm]  = String(timeStr || '09:00').split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm || 0);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Paris', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(new Date(guess)).map(p => [p.type, p.value]));
  const asParis = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute);
  const offsetMs = asParis - guess;
  return new Date(guess - offsetMs);
}
const pad2 = n => String(n).padStart(2, '0');
function icsStamp(dt) {
  return `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}${pad2(dt.getUTCSeconds())}Z`;
}
const REYCE_PLACE = 'REYCE — 47 chemin du Pras, 69350 La Mulatière';
function calendarEvent(data, svc) {
  const start = parisToUtc(data.date, data.time);
  const minutes = Math.max(60, (svc && svc.durationMin) || 60);
  const end = new Date(start.getTime() + minutes * 60000);
  const veh = [data.vehicleType, data.vehicleModel].filter(Boolean).join(' — ');
  const title = `REYCE — ${svc ? svc.name : 'Rendez-vous'}`;
  const details = `Rendez-vous à l'atelier REYCE.${veh ? '\nVéhicule : ' + veh : ''}\nRèglement sur place.\nUne question ou un empêchement : 07 63 00 43 85.`;
  return { start, end, title, details };
}
function googleCalendarUrl(data, svc) {
  const ev = calendarEvent(data, svc);
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE'
    + '&text=' + encodeURIComponent(ev.title)
    + '&dates=' + icsStamp(ev.start) + '/' + icsStamp(ev.end)
    + '&details=' + encodeURIComponent(ev.details)
    + '&location=' + encodeURIComponent(REYCE_PLACE);
}
function icsEscape(t) { return String(t).replace(/\\/g, '\\\\').replace(/;/g, '\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n'); }
function buildIcs(data, svc, uid) {
  const ev = calendarEvent(data, svc);
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//REYCE//Reservation//FR', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${uid || crypto.randomUUID()}@reyce.fr`,
    `DTSTAMP:${icsStamp(new Date())}`,
    `DTSTART:${icsStamp(ev.start)}`,
    `DTEND:${icsStamp(ev.end)}`,
    `SUMMARY:${icsEscape(ev.title)}`,
    `DESCRIPTION:${icsEscape(ev.details)}`,
    `LOCATION:${icsEscape(REYCE_PLACE)}`,
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Rendez-vous REYCE demain', 'TRIGGER:-P1D', 'END:VALARM',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Rendez-vous REYCE dans 2 heures', 'TRIGGER:-PT2H', 'END:VALARM',
    'END:VEVENT', 'END:VCALENDAR'
  ].join('\r\n');
}
// Bloc « Ajouter à l'agenda » commun aux e-mails de confirmation et de rappel.
function calendarButtonHtml(data, svc) {
  const url = googleCalendarUrl(data, svc);
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 28px;width:100%"><tr><td>
    <a href="${url}" target="_blank" style="display:block;text-align:center;padding:14px 24px;background:#ffffff;color:#080808;font-size:11px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;text-decoration:none;">Ajouter à Google Agenda</a>
    <p style="font-size:11px;color:#666;line-height:1.7;margin:10px 0 0;text-align:center;">Apple Agenda, Outlook : ouvrez la pièce jointe « rendez-vous-reyce.ics ».</p>
  </td></tr></table>`;
}

// ── Jeton de confirmation de venue (rappel de la veille) ──────
// Jeton signé (HMAC) sans stockage : identifiant du rendez-vous + date limite. La page reçoit le
// jeton dans l'adresse ; seul un clic sur le bouton de cette page enregistre la confirmation, ce qui
// évite qu'un antivirus ou un aperçu de messagerie « confirme » à la place du client.
// Secret des liens signés : APP_SECRET, sinon ADMIN_TOKEN ; à défaut, un secret aléatoire propre au processus
// (les liens signés cessent alors d'être valides au redémarrage, mais personne ne peut les forger).
const FALLBACK_APP_SECRET = crypto.randomBytes(32).toString('hex');
function apptTokenSecret() { return process.env.APP_SECRET || process.env.ADMIN_TOKEN || FALLBACK_APP_SECRET; }
function signApptToken(id, expMs) {
  const p = Buffer.from(`${id}.${expMs}`).toString('base64url');
  const sig = crypto.createHmac('sha256', apptTokenSecret()).update(p).digest('base64url').slice(0, 32);
  return `${p}.${sig}`;
}
function verifyApptToken(token) {
  try {
    const [p, sig] = String(token || '').split('.');
    if (!p || !sig) return null;
    const expect = crypto.createHmac('sha256', apptTokenSecret()).update(p).digest('base64url').slice(0, 32);
    if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
    const [id, exp] = Buffer.from(p, 'base64url').toString().split('.');
    if (!id || !(Number(exp) > Date.now())) return null;
    return { id };
  } catch (e) { return null; }
}

// ── Email client : confirmation de réservation ────────────────
function buildClientEmail(data, svc) {
  const tintLine = data.tintOption
    ? `<tr><td class="label">Film teinté</td><td>${data.tintOption === 'legal' ? 'Homologuée' : 'Très sombre'}</td></tr>`
    : '';
  const vehicleLine = escapeHtml([data.vehicleType, data.vehicleModel].filter(Boolean).join(' — ') || '—');
  const notesLine = data.client.notes?.trim()
    ? `<tr><td class="label">Notes</td><td>${escapeHtml(data.client.notes)}</td></tr>`
    : '';
  const onSite = data.paymentType === 'on_site';
  const paymentRow = onSite
    ? `<tr><td class="lbl">Montant estimé</td><td class="val"><span class="accent">${((data.totalCents ?? svc.priceCents) / 100)}&thinsp;€</span> — à régler sur place</td></tr>`
    : `<tr><td class="lbl">Acompte payé</td><td class="val"><span class="accent">${svc.depositCents / 100}&thinsp;€</span> — déduit du montant final</td></tr>`;
  const cancelBoxText = onSite
    ? `<strong>Annulation :</strong> merci de nous prévenir le plus tôt possible en cas d'empêchement, idéalement plus de 24h à l'avance.`
    : `<strong>Annulation :</strong> toute annulation moins de 24h avant le rendez-vous ou absence non signalée pourra entraîner la conservation de l'acompte.<br><br>Pour modifier ou annuler, contactez-nous le plus tôt possible.`;

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#070707; font-family:'Helvetica Neue',Helvetica,Arial,sans-serif; color:#e0e0e0; -webkit-font-smoothing:antialiased; }
  .wrap { max-width:560px; margin:0 auto; padding:56px 32px; }
  .logo { font-size:18px; font-weight:600; letter-spacing:0.38em; text-transform:uppercase; color:#fff; margin-bottom:56px; }
  .check { width:48px; height:48px; border:1px solid rgba(191,200,208,0.3); border-radius:50%; display:flex; align-items:center; justify-content:center; margin-bottom:28px; }
  .title { font-size:30px; font-weight:300; color:#fff; line-height:1.2; margin-bottom:10px; font-style:italic; }
  .sub { font-size:14px; color:#777; margin-bottom:48px; line-height:1.75; }
  .badge { display:inline-block; border:1px solid #222; padding:5px 14px; font-size:10px; letter-spacing:0.22em; text-transform:uppercase; color:#bfc8d0; margin-bottom:28px; }
  .table { width:100%; border-collapse:collapse; margin-bottom:28px; }
  .table td { padding:14px 0; border-bottom:1px solid #181818; font-size:14px; vertical-align:top; line-height:1.5; }
  .table td.lbl { color:#555; font-size:10px; letter-spacing:0.18em; text-transform:uppercase; width:40%; padding-top:16px; }
  .table td.val { color:#e0e0e0; }
  .accent { color:#bfc8d0; font-weight:500; }
  .box { background:#0f0f0f; border:1px solid #1c1c1c; padding:20px 24px; margin-bottom:32px; }
  .box p { font-size:13px; color:#666; line-height:1.8; }
  .box strong { color:#999; }
  .divider { border:none; border-top:1px solid #181818; margin:32px 0; }
  .addr-title { font-size:10px; letter-spacing:0.22em; text-transform:uppercase; color:#555; margin-bottom:12px; }
  .addr-val { font-size:13px; color:#888; line-height:1.9; }
  .addr-val a { color:#999; text-decoration:none; }
  .footer { border-top:1px solid #141414; padding-top:24px; margin-top:40px; }
  .footer p { font-size:11px; color:#444; line-height:1.8; }
  .footer a { color:#555; text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">

  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>

  <div class="check">
    <svg width="16" height="13" viewBox="0 0 16 13" fill="none"><path d="M1 6.5l4.5 4.5L15 1" stroke="#bfc8d0" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </div>

  <p class="title">Votre rendez-vous<br>est confirmé.</p>
  <p class="sub">
    Bonjour ${escapeHtml(data.client.firstName)},<br>
    ${onSite ? 'votre créneau est réservé.' : 'votre acompte a bien été encaissé.'} Nous avons hâte de prendre soin de votre véhicule.
  </p>

  <div class="badge">Récapitulatif de réservation</div>

  <table class="table">
    <tr><td class="lbl">Prestation</td><td class="val">${svc.name}</td></tr>
    <tr><td class="lbl">Date</td><td class="val">${formatDate(data.date)}</td></tr>
    <tr><td class="lbl">Heure</td><td class="val">${data.time}</td></tr>
    <tr><td class="lbl">Véhicule</td><td class="val">${vehicleLine}</td></tr>
    ${tintLine}
    ${notesLine}
    ${paymentRow}
  </table>

  ${calendarButtonHtml(data, svc)}

  <div class="box">
    <p>${cancelBoxText}</p>
  </div>

  <hr class="divider">

  <p class="addr-title">Où nous trouver</p>
  <p class="addr-val">
    47 chemin du Pras · La Mulatière, Lyon<br>
    07 63 00 43 85<br>
    reyceatelier@gmail.com
  </p>

  <div class="footer">
    <p>
      REYCE · Atelier automobile premium · Lyon<br>
      www.reyce.fr · @reyce.lyon
    </p>
  </div>

</div>
</body>
</html>`;

  return {
    subject: `Réservation confirmée — ${svc.name} · ${formatDate(data.date)}`,
    html
  };
}

// ── Email propriétaire : nouvelle réservation ─────────────────
function buildOwnerEmail(data, svc) {
  const tintLine = data.tintOption
    ? `<tr><td class="label">Film teinté</td><td>${data.tintOption === 'legal' ? 'Homologuée' : 'Très sombre'}</td></tr>`
    : '';
  const vehicleLine = escapeHtml([data.vehicleType, data.vehicleModel].filter(Boolean).join(' — ') || '—');
  const notesLine = data.client.notes?.trim()
    ? `<tr><td class="label">Notes client</td><td>${escapeHtml(data.client.notes)}</td></tr>`
    : '';
  const onSite = data.paymentType === 'on_site';
  const paymentRow = onSite
    ? `<tr><td class="label">Montant estimé</td><td><span class="amount">${((data.totalCents ?? svc.priceCents) / 100)}&thinsp;€</span> — à régler sur place</td></tr>`
    : `<tr><td class="label">Acompte reçu</td><td><span class="amount">${svc.depositCents / 100}&thinsp;€</span></td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#080808; font-family:'Helvetica Neue',Helvetica,Arial,sans-serif; color:#e8e8e8; -webkit-font-smoothing:antialiased; }
  .wrap { max-width:560px; margin:0 auto; padding:48px 24px; }
  .logo { font-size:22px; font-weight:500; letter-spacing:0.35em; text-transform:uppercase; color:#ffffff; margin-bottom:48px; }
  .badge { display:inline-block; background:#1a1a1a; border:1px solid #2a2a2a; padding:6px 14px; font-size:11px; letter-spacing:0.18em; text-transform:uppercase; color:#bfc8d0; margin-bottom:32px; }
  .title { font-size:24px; font-weight:300; color:#ffffff; line-height:1.2; margin-bottom:8px; }
  .sub { font-size:14px; color:#888; margin-bottom:32px; line-height:1.7; }
  .table { width:100%; border-collapse:collapse; margin-bottom:32px; }
  .table td { padding:13px 0; border-bottom:1px solid #1c1c1c; font-size:14px; vertical-align:top; }
  .table td.label { color:#666; font-size:11px; letter-spacing:0.12em; text-transform:uppercase; width:38%; padding-top:15px; }
  .table td:last-child { color:#e8e8e8; }
  .amount { font-size:20px; color:#bfc8d0; font-weight:400; }
  .footer { border-top:1px solid #1a1a1a; padding-top:28px; }
  .footer p { font-size:12px; color:#555; line-height:1.8; }
</style>
</head>
<body>
<div class="wrap">

  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <div class="badge">Nouvelle réservation</div>

  <p class="title">Nouveau rendez-vous confirmé.</p>
  <p class="sub">${onSite ? 'Un client vient de réserver un créneau (règlement sur place).' : 'Un client vient de réserver et de payer son acompte avec succès.'}</p>

  <table class="table">
    <tr><td class="label">Prestation</td><td>${svc.name}</td></tr>
    <tr><td class="label">Date</td><td>${formatDate(data.date)}</td></tr>
    <tr><td class="label">Heure</td><td>${data.time}</td></tr>
    <tr><td class="label">Véhicule</td><td>${vehicleLine}</td></tr>
    ${tintLine}
    <tr><td class="label">Client</td><td>${escapeHtml(data.client.firstName)} ${escapeHtml(data.client.lastName)}</td></tr>
    <tr><td class="label">Téléphone</td><td>${escapeHtml(data.client.phone)}</td></tr>
    <tr><td class="label">Email</td><td>${escapeHtml(data.client.email)}</td></tr>
    ${notesLine}
    ${paymentRow}
  </table>

  <div class="footer">
    <p>Email automatique — REYCE Booking System</p>
  </div>

</div>
</body>
</html>`;

  return {
    subject: `[RDV] ${svc.name} — ${data.client.firstName} ${data.client.lastName} · ${formatDate(data.date)} à ${data.time}`,
    html
  };
}

// ── Email marketing (promos, actualités...) — envoi manuel depuis l'admin ──
function buildMarketingEmail(firstName, subject, bodyText) {
  const paragraphs = String(bodyText || '')
    .split(/\n{2,}/)
    .map(p => `<p style="margin:0 0 20px;">${p.replace(/\n/g, '<br>')}</p>`)
    .join('');

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#070707; font-family:'Helvetica Neue',Helvetica,Arial,sans-serif; color:#e0e0e0; -webkit-font-smoothing:antialiased; }
  .wrap { max-width:560px; margin:0 auto; padding:56px 32px; }
  .logo { font-size:18px; font-weight:600; letter-spacing:0.38em; text-transform:uppercase; color:#fff; margin-bottom:48px; }
  .title { font-size:26px; font-weight:300; color:#fff; line-height:1.25; margin-bottom:28px; font-style:italic; }
  .body { font-size:14px; color:#aaa; line-height:1.8; margin-bottom:8px; }
  .divider { border:none; border-top:1px solid #181818; margin:40px 0 32px; }
  .addr-title { font-size:10px; letter-spacing:0.22em; text-transform:uppercase; color:#555; margin-bottom:12px; }
  .addr-val { font-size:13px; color:#888; line-height:1.9; }
  .footer { border-top:1px solid #141414; padding-top:24px; margin-top:40px; }
  .footer p { font-size:11px; color:#444; line-height:1.8; }
</style>
</head>
<body>
<div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <p class="title">Bonjour ${firstName || ''},</p>
  <div class="body">${paragraphs}</div>
  <hr class="divider">
  <p class="addr-title">Où nous trouver</p>
  <p class="addr-val">47 chemin du Pras · La Mulatière, Lyon<br>07 63 00 43 85<br>reyceatelier@gmail.com</p>
  <div class="footer"><p>REYCE · Atelier automobile premium · Lyon<br>www.reyce.fr · @reyce.lyon</p></div>
</div>
</body>
</html>`;

  return { subject, html };
}

// ── Gmail OAuth2 : obtenir un access token ────────────────────
async function getAccessToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body:    new URLSearchParams({
      client_id:     process.env.GMAIL_CLIENT_ID,
      client_secret: process.env.GMAIL_CLIENT_SECRET,
      refresh_token: process.env.GMAIL_REFRESH_TOKEN,
      grant_type:    'refresh_token'
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`OAuth2 token error: ${JSON.stringify(data)}`);
  return data.access_token;
}

// ── Sécurité : échappement HTML + nettoyage d'en-têtes email ──
// escapeHtml : toute valeur saisie par un visiteur (nom, message, notes...)
// doit passer par ici avant d'être interpolée dans un template email HTML,
// sinon un client mal intentionné peut injecter des balises dans l'email
// reçu par le propriétaire (contenu trompeur, faux lien, mise en page cassée).
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
// Un en-tête email (To/From) ne doit jamais contenir de retour à la ligne :
// une adresse "email" saisie par un visiteur pourrait sinon injecter des
// en-têtes supplémentaires (ex. Bcc:) et transformer l'envoi Gmail
// authentifié de REYCE en relais de spam. Le sujet est déjà protégé par son
// encodage base64 (RFC 2047) ; ceci protège spécifiquement To:/From:.
function sanitizeHeaderValue(str) {
  return String(str || '').replace(/[\r\n]+/g, ' ').trim();
}
// Une adresse ne peut contenir ni guillemet, ni apostrophe, ni chevron, ni barre oblique inverse :
// ces caractères permettraient d'injecter du code dans l'espace d'administration.
const EMAIL_RE = /^[^\s@<>"'`\\]+@[^\s@<>"'`\\]+\.[^\s@<>"'`\\]+$/;
// Journaux du serveur : jamais une adresse e-mail ni un numéro de téléphone en clair (on garde de quoi retrouver un message sans exposer la personne).
function maskEmail(e) { const s = String(e || ''); const i = s.indexOf('@'); return i > 1 ? s[0] + '***' + s.slice(i) : (s ? '***' : ''); }
function maskPhone(p) { const d = String(p || '').replace(/\D/g, ''); return d.length > 4 ? '••••' + d.slice(-2) : '••'; }
function isValidEmail(str) {
  return typeof str === 'string' && str.length <= 254 && EMAIL_RE.test(str.trim());
}

// ── Sécurité : neutralisation de tout texte saisi par un visiteur ──────────
// Noms, modèle de véhicule, notes, messages… sont affichés plus tard dans le CRM et dans des e-mails.
// On supprime à la source ce qui permettrait d'y glisser du HTML ou du JavaScript : chevrons et barre
// oblique inverse supprimés, guillemets et apostrophes remplacés par leurs formes typographiques (« O'Brien » → « O’Brien »).
function cleanText(v, max, multiline) {
  let t = String(v == null ? '' : v);
  t = multiline ? t.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ') : t.replace(/[\u0000-\u001f\u007f]/g, ' ');
  return t.replace(/'/g, '\u2019').replace(/["`]/g, '\u201d').replace(/[<>\\]/g, '').trim().slice(0, max || 200);
}
function cleanPhone(v) { return String(v == null ? '' : v).replace(/[^0-9+().\s-]/g, '').trim().slice(0, 25); }
function cleanClient(c) {
  const o = c && typeof c === 'object' ? c : {};
  return {
    firstName: cleanText(o.firstName, 80),
    lastName:  cleanText(o.lastName, 80),
    email:     typeof o.email === 'string' ? o.email.trim().slice(0, 254) : '',
    phone:     cleanPhone(o.phone),
    notes:     o.notes ? cleanText(o.notes, 1000, true) : undefined
  };
}
// Une pièce jointe n'est acceptée que si son contenu est réellement une photo (le type annoncé par le navigateur ne prouve rien).
function imageKind(f) {
  const b = f && f.buffer;
  if (!b || b.length < 12) return null;
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return { ext: 'png', mime: 'image/png' };
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return { ext: 'webp', mime: 'image/webp' };
  if (b.toString('ascii', 4, 8) === 'ftyp' && /^(heic|heix|hevc|heim|heis|mif1|msf1)/.test(b.toString('ascii', 8, 12))) return { ext: 'heic', mime: 'image/heic' };
  return null;
}

// ── Envoi via Gmail REST API (HTTPS port 443) ─────────────────
async function sendEmail(to, subject, html, attachments, opts) {
  const accessToken = await getAccessToken();
  const from        = `"REYCE" <${sanitizeHeaderValue(process.env.GMAIL_USER)}>`;
  const toSafe      = sanitizeHeaderValue(to);
  // Reply-To : n'est ajouté que pour une adresse valide (jamais de saut de ligne dans un en-tête).
  const replyTo      = opts && opts.replyTo && isValidEmail(opts.replyTo) ? sanitizeHeaderValue(opts.replyTo) : null;
  const replyHdr     = replyTo ? [`Reply-To: ${replyTo}`] : [];
  const subjectHdr  = `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`;

  let raw;
  if (attachments && attachments.length) {
    const boundary = 'reyce_' + Date.now();
    const parts = [
      `From: ${from}`,
      `To: ${toSafe}`,
      ...replyHdr,
      subjectHdr,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(html).toString('base64'),
      ''
    ];
    attachments.forEach(att => {
      const safeName = sanitizeHeaderValue(att.filename).replace(/"/g, "'");
      parts.push(
        `--${boundary}`,
        `Content-Type: ${att.contentType || 'application/octet-stream'}; name="${safeName}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${safeName}"`,
        '',
        att.buffer.toString('base64'),
        ''
      );
    });
    parts.push(`--${boundary}--`);
    raw = parts.join('\r\n');
  } else {
    raw = [
      `From: ${from}`,
      `To: ${toSafe}`,
      ...replyHdr,
      subjectHdr,
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(html).toString('base64')
    ].join('\r\n');
  }

  const encoded = Buffer.from(raw).toString('base64url');

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method:  'POST',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type':  'application/json'
    },
    body: JSON.stringify({ raw: encoded })
  });

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Gmail API ${res.status}: ${err}`);
  }

  return res.json();
}

// ── Accusé de réception automatique d'une demande de devis ────
// Message court envoyé au client juste après sa demande : il sait que la demande est
// bien arrivée et peut répondre tout de suite (photos, précisions). Contenu fixe,
// sans publicité ni suivi. Aucun délai de réponse n'est promis, seulement les horaires.
// Un même destinataire ne reçoit qu'un accusé toutes les 6 h : l'envoi ne peut pas servir
// à inonder la boîte de quelqu'un d'autre avec son adresse saisie dans le formulaire.
const ACK_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const ackRecents = new Map();
const CIBLES = { tesla: 'votre Tesla', neuve: 'votre voiture neuve', sportive: 'votre véhicule sportif' };
function cibleFromSource(source) {
  const m = /(?:^|\|\s*)cible=([a-z-]+)/i.exec(String(source || ''));
  return m ? m[1].toLowerCase() : '';
}
function buildLeadAck(firstName, vehicleInfo, cible, subject) {
  const first = escapeHtml(String(firstName || '').trim().slice(0, 60));
  const veh = vehicleInfo ? escapeHtml(String(vehicleInfo).slice(0, 120)) : '';
  const prestation = escapeHtml(String(subject || 'Demande de devis').slice(0, 80));
  const about = CIBLES[cible] || 'votre véhicule';
  // Sujet réel de la demande (l'accusé disait toujours « PPF », même pour un polissage, une céramique ou une demande professionnelle)
  const subj = String(subject || '').toLowerCase();
  const TOPICS = [[/ppf/, 'au PPF', 'PPF'], [/polissage/, 'au polissage', 'polissage'], [/c[ée]ramique/, 'à la protection céramique', 'céramique'],
                  [/professionnel/, 'à nos services pour les professionnels', 'professionnel'], [/car staging/, 'au Car Staging', 'Car Staging']];
  const hits = TOPICS.filter(t => t[0].test(subj));
  const topic = hits.length === 1 ? hits[0][1] : 'à nos prestations';
  const topicShort = hits.length === 1 ? hits[0][2] : '';
  const forWhat = hits.length === 1 && hits[0][2] === 'professionnel' ? '' : ' pour ' + about;
  const wa = 'https://wa.me/33763004385?text=' + encodeURIComponent('Bonjour Reyce, je viens de faire une demande de devis' + (topicShort ? ' ' + topicShort : '') + ' sur votre site.');
  // Même charte que l'e-mail de confirmation de rendez-vous (buildClientEmail).
  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#070707; font-family:'Helvetica Neue',Helvetica,Arial,sans-serif; color:#e0e0e0; -webkit-font-smoothing:antialiased; }
  .wrap { max-width:560px; margin:0 auto; padding:56px 32px; }
  .logo { font-size:18px; font-weight:600; letter-spacing:0.38em; text-transform:uppercase; color:#fff; margin-bottom:56px; }
  .check { width:48px; height:48px; border:1px solid rgba(191,200,208,0.3); border-radius:50%; display:flex; align-items:center; justify-content:center; margin-bottom:28px; }
  .title { font-size:30px; font-weight:300; color:#fff; line-height:1.2; margin-bottom:10px; font-style:italic; }
  .sub { font-size:14px; color:#777; margin-bottom:48px; line-height:1.75; }
  .badge { display:inline-block; border:1px solid #222; padding:5px 14px; font-size:10px; letter-spacing:0.22em; text-transform:uppercase; color:#bfc8d0; margin-bottom:28px; }
  .table { width:100%; border-collapse:collapse; margin-bottom:28px; }
  .table td { padding:14px 0; border-bottom:1px solid #181818; font-size:14px; vertical-align:top; line-height:1.5; }
  .table td.lbl { color:#555; font-size:10px; letter-spacing:0.18em; text-transform:uppercase; width:40%; padding-top:16px; }
  .table td.val { color:#e0e0e0; }
  .box { background:#0f0f0f; border:1px solid #1c1c1c; padding:20px 24px; margin-bottom:28px; }
  .box p { font-size:13px; color:#666; line-height:1.8; }
  .box strong { color:#999; }
  .btn { display:block; text-align:center; padding:14px 28px; background:#fff; color:#080808 !important; font-size:11px; font-weight:600; letter-spacing:0.18em; text-transform:uppercase; text-decoration:none; margin-bottom:8px; }
  .divider { border:none; border-top:1px solid #181818; margin:32px 0; }
  .addr-title { font-size:10px; letter-spacing:0.22em; text-transform:uppercase; color:#555; margin-bottom:12px; }
  .addr-val { font-size:13px; color:#888; line-height:1.9; }
  .addr-val a { color:#999; text-decoration:none; }
  .footer { border-top:1px solid #141414; padding-top:24px; margin-top:40px; }
  .footer p { font-size:11px; color:#444; line-height:1.8; }
</style>
</head>
<body>
<div class="wrap">

  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>

  <div class="check">
    <svg width="16" height="13" viewBox="0 0 16 13" fill="none"><path d="M1 6.5l4.5 4.5L15 1" stroke="#bfc8d0" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
  </div>

  <p class="title">Votre demande<br>est bien reçue.</p>
  <p class="sub">
    Bonjour ${first},<br>
    merci de l'intérêt que vous portez ${topic}${forWhat}. Nous étudions votre demande et revenons vers vous par téléphone ou par e-mail.
  </p>

  <div class="badge">Récapitulatif de votre demande</div>

  <table class="table">
    <tr><td class="lbl">Demande</td><td class="val">${prestation}</td></tr>
    ${veh ? `<tr><td class="lbl">Véhicule</td><td class="val">${veh}</td></tr>` : ''}
    <tr><td class="lbl">Notre disponibilité</td><td class="val">Du lundi au samedi, de 9 h à 19 h</td></tr>
  </table>

  <div class="box">
    <p><strong>Pour aller plus vite :</strong> répondez directement à cet e-mail avec quelques photos de votre véhicule, ou écrivez-nous sur WhatsApp.</p>
  </div>

  <a class="btn" href="${wa}">Écrire sur WhatsApp</a>

  <hr class="divider">

  <p class="addr-title">Où nous trouver</p>
  <p class="addr-val">
    47 chemin du Pras · La Mulatière, Lyon<br>
    <a href="tel:+33763004385">07 63 00 43 85</a><br>
    reyceatelier@gmail.com
  </p>

  <div class="footer">
    <p>
      REYCE · Atelier automobile premium · Lyon<br>
      www.reyce.fr · @reyce.lyon<br><br>
      Cet e-mail confirme la demande que vous venez de faire sur www.reyce.fr. Si vous n'en êtes pas à l'origine, ignorez-le : aucune suite ne sera donnée.
    </p>
  </div>

</div>
</body>
</html>`;
  return { subject: 'REYCE — votre demande de devis est bien reçue', html };
}
// Meilleur effort : une erreur ici ne doit jamais empêcher l'envoi de la demande à l'atelier.
async function sendLeadAck(email, firstName, vehicleInfo, source, subject) {
  try {
    const key = String(email).trim().toLowerCase();
    const last = ackRecents.get(key);
    if (last && Date.now() - last < ACK_COOLDOWN_MS) { console.log('[Accusé] déjà envoyé récemment — ignoré'); return; }
    ackRecents.set(key, Date.now());
    if (ackRecents.size > 5000) { for (const [k, t] of ackRecents) if (Date.now() - t > ACK_COOLDOWN_MS) ackRecents.delete(k); }
    const m = buildLeadAck(firstName, vehicleInfo, cibleFromSource(source), subject);
    await sendEmail(email, m.subject, m.html);
    console.log('[Accusé] ✓ envoyé au client');
  } catch (err) {
    console.error('[Accusé] ✗', safeMsg(err));
  }
}

// ── Envoi des deux emails de confirmation ─────────────────────
async function sendConfirmationEmails(data, svc) {
  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_CLIENT_SECRET || !process.env.GMAIL_REFRESH_TOKEN) {
    console.error('[Email] Variables Gmail OAuth2 manquantes — emails ignorés');
    return;
  }

  if (!svc) {
    console.error('[Email] Service introuvable — emails ignorés');
    return;
  }

  const clientMail = buildClientEmail(data, svc);
  const ownerMail  = buildOwnerEmail(data, svc);
  const ownerEmail = process.env.OWNER_EMAIL || process.env.GMAIL_USER;

  try {
    const ics = [{ filename: 'rendez-vous-reyce.ics', contentType: 'text/calendar; charset=UTF-8; method=PUBLISH', buffer: Buffer.from(buildIcs(data, svc, data.sessionId || undefined), 'utf8') }];
    await sendEmail(data.client.email, clientMail.subject, clientMail.html, ics);
    console.log(`[Email] ✓ Client → ${maskEmail(data.client.email)}`);
  } catch (err) {
    console.error(`[Email] ✗ Client → ${maskEmail(data.client.email)} | ${safeMsg(err)}`);
  }

  try {
    await sendEmail(ownerEmail, ownerMail.subject, ownerMail.html);
    console.log(`[Email] ✓ Owner → ${ownerEmail}`);
  } catch (err) {
    console.error(`[Email] ✗ Owner → ${ownerEmail} | ${safeMsg(err)}`);
  }
}

// ============================================================
// SMS via Twilio
// ============================================================
async function sendSMS(to, body) {
  const sid   = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from  = process.env.TWILIO_PHONE_NUMBER;

  if (!sid || !token || !from) {
    console.log('[SMS] Twilio non configuré — ignoré');
    return;
  }

  const phone = to.startsWith('+') ? to : `+33${to.replace(/^0/, '')}`;

  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method:  'POST',
    headers: {
      'Authorization': 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
      'Content-Type':  'application/x-www-form-urlencoded'
    },
    body: new URLSearchParams({ From: from, To: phone, Body: body })
  });

  if (!res.ok) { const e = await res.text(); throw new Error(`Twilio ${res.status}: ${e}`); }
  console.log(`[SMS] ✓ Envoyé → ${maskPhone(phone)}`);
  return res.json();
}

// ============================================================
// Google Calendar
// ============================================================
async function createCalendarEvent(data, svc) {
  const clientId     = process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GMAIL_CLIENT_SECRET;
  const refreshToken = process.env.GOOGLE_CALENDAR_REFRESH_TOKEN;

  if (!clientId || !clientSecret || !refreshToken) {
    console.log('[Calendar] GOOGLE_CALENDAR_REFRESH_TOKEN non configuré — ignoré');
    return;
  }

  try {
    // Obtenir un access token
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method:  'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body:    new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' })
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) throw new Error(`OAuth: ${JSON.stringify(tokenData)}`);
    const accessToken = tokenData.access_token;

    // Calculer start/end
    const [y, m, d]  = data.date.split('-').map(Number);
    const [h, min]   = data.time.split(':').map(Number);
    const start      = new Date(y, m - 1, d, h, min);
    const end        = new Date(start.getTime() + svc.durationMin * 60000);

    const pad = n => String(n).padStart(2, '0');
    const fmt = dt => `${dt.getFullYear()}-${pad(dt.getMonth()+1)}-${pad(dt.getDate())}T${pad(dt.getHours())}:${pad(dt.getMinutes())}:00`;

    const vehicleStr = [data.vehicleType, data.vehicleModel].filter(Boolean).join(' — ') || '—';

    const event = {
      summary:     `${svc.name} — ${data.client.firstName} ${data.client.lastName}`,
      description: [
        `Prestation : ${svc.name}`,
        `Client : ${data.client.firstName} ${data.client.lastName}`,
        `Téléphone : ${data.client.phone}`,
        `Email : ${data.client.email}`,
        `Véhicule : ${vehicleStr}`,
        data.paymentType === 'on_site'
          ? `Règlement : sur place — ${((data.totalCents ?? svc.priceCents) / 100)} €`
          : `Acompte payé : ${svc.depositCents / 100} €`,
        data.client.notes?.trim() ? `Notes : ${data.client.notes}` : null
      ].filter(Boolean).join('\n'),
      start: { dateTime: fmt(start), timeZone: 'Europe/Paris' },
      end:   { dateTime: fmt(end),   timeZone: 'Europe/Paris' }
    };

    const calId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID || 'primary');
    const calRes = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId}/events`, {
      method:  'POST',
      headers: { 'Authorization': `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body:    JSON.stringify(event)
    });

    if (!calRes.ok) { const e = await calRes.text(); throw new Error(`${calRes.status}: ${e}`); }
    const created = await calRes.json();
    console.log('[Calendar] ✓ Événement créé', created.id);
    return created.id;
  } catch (err) {
    console.error('[Calendar] ✗', safeMsg(err));
    return null;
  }
}

// Supprime un événement que le site avait créé (identifié par son id Google). Retourne true si l'événement
// n'existe plus ensuite (supprimé maintenant, ou déjà supprimé).
async function deleteCalendarEvent(eventId) {
  const clientId = process.env.GMAIL_CLIENT_ID, clientSecret = process.env.GMAIL_CLIENT_SECRET, refreshToken = process.env.GOOGLE_CALENDAR_REFRESH_TOKEN;
  if (!eventId || !clientId || !clientSecret || !refreshToken) return false;
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' })
    });
    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) throw new Error(`OAuth: ${JSON.stringify(tokenData)}`);
    const calId = encodeURIComponent(process.env.GOOGLE_CALENDAR_ID || 'primary');
    const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calId}/events/${encodeURIComponent(eventId)}`, {
      method: 'DELETE', headers: { 'Authorization': `Bearer ${tokenData.access_token}` }
    });
    return r.ok || r.status === 404 || r.status === 410;
  } catch (err) {
    console.error('[Calendar] ✗ Suppression impossible :', safeMsg(err));
    return false;
  }
}

// Crée l'événement Calendar puis enregistre son id / statut de synchro sur
// la réservation. Une réservation payée n'est JAMAIS perdue si Calendar
// échoue : on marque simplement google_sync_status="error" pour un retry
// ultérieur, le rendez-vous reste "confirmed" en base.
async function syncCalendarForBooking(sessionId, data, svc) {
  const eventId = await createCalendarEvent(data, svc);
  try {
    await prisma.appointment.update({
      where: { stripeSessionId: sessionId },
      data: eventId
        ? { googleEventId: eventId, googleSyncStatus: 'synced', googleSyncError: null }
        : { googleSyncStatus: 'error', googleSyncError: 'Échec de création de l\'événement Calendar' }
    });
  } catch (err) {
    console.error('[Calendar] ✗ Enregistrement du statut de synchro impossible :', safeMsg(err));
  }
}

// ============================================================
// Webhook Stripe
// IMPORTANT : avant express.json() — Stripe nécessite le body brut
// ============================================================
app.post('/api/webhook',
  express.raw({ type: 'application/json' }),
  async (req, res) => {
    const sig = req.headers['stripe-signature'];
    let event;

    try {
      event = stripe.webhooks.constructEvent(
        req.body,
        sig,
        process.env.STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      console.error('[Webhook] Signature invalide :', safeMsg(err));
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;

      if (session.metadata?.bookingType === 'reyce') {
        // Validation côté serveur : on ne considère jamais un rendez-vous
        // comme payé sur la seule base de l'événement webhook, on vérifie
        // explicitement le statut de paiement renvoyé par Stripe.
        if (session.payment_status !== 'paid') {
          console.warn(`[Webhook] Session ${session.id} complétée mais payment_status="${session.payment_status}" — ignorée`);
          res.json({ received: true });
          return;
        }

        try {
          const data = JSON.parse(session.metadata.bookingData);
          const svc  = SERVICES[data.service];

          await confirmPayment(session.id, session);
          upsertClientFromGuest(data.client).catch(() => {});

          console.log(`[Webhook] ✓ Réservation confirmée : ${session.id}`);

          // Envoi des emails de confirmation (non bloquant)
          sendConfirmationEmails(data, svc).catch(err =>
            console.error('[Email] Erreur post-webhook :', safeMsg(err))
          );

          // Création de l'événement Google Calendar (non bloquant)
          syncCalendarForBooking(session.id, data, svc).catch(err =>
            console.error('[Calendar] Erreur post-webhook :', safeMsg(err))
          );

          // SMS de confirmation (non bloquant)
          if (data.client?.phone) {
            const smsBody = `REYCE — Votre réservation est confirmée.\n${svc.name} · ${formatDate(data.date)} à ${data.time}\nAtelier : 47 chemin du Pras, La Mulatière`;
            sendSMS(data.client.phone, smsBody).catch(err =>
              console.error('[SMS] Erreur post-webhook :', safeMsg(err))
            );
          }

        } catch (e) {
          console.error('[Webhook] Erreur sauvegarde :', safeMsg(e));
        }
      }
    }

    res.json({ received: true });
  }
);

// ============================================================
// Middleware
// IMPORTANT : express.static et express.json après le webhook
// ============================================================
// express.static(__dirname) servait tout le dossier du dépôt, y compris
// server.js, db.js, package.json, prisma/schema.prisma et docs/ — tous
// directement téléchargeables par URL. Liste blanche explicite : seuls les
// dossiers/fichiers réellement destinés au public sont servis. Tout le
// reste (code serveur, schéma de base de données, .env*, node_modules)
// devient invisible par URL directe, sans réorganiser les 120 pages
// existantes qui référencent leurs assets en chemin relatif.
// ── Adresses propres : /prestations plutôt que /prestations.html ──────────
// Chaque page du dépôt (fichier .html à la racine) est servie sans extension. L'ancienne adresse avec « .html »
// (liens existants, favoris, moteurs de recherche, annonces) renvoie en 301 vers la nouvelle, requête conservée (utm, gclid, fbclid).
// Les pages transactionnelles gardent leur adresse : liens déjà envoyés par e-mail, retour de paiement, page de remerciement des annonces.
const fs = require('fs');
// Page privée de la soirée : jamais indexée, jamais mise en cache durablement (l'en-tête doit précéder l'envoi du fichier par la règle des adresses propres ci-dessous)
// Les deux pages privées sont servies avec leur feuille de style intégrée (une requête de moins avant le premier affichage, et jamais de feuille
// périmée en cache). Politique de sécurité propre à ces pages : rien ne peut être chargé ni envoyé ailleurs que sur le site (scripts, images,
// connexions, formulaires, cadres), et seuls les blocs en ligne de la page elle-même sont admis (empreintes calculées à partir du texte servi).
// Même si un contenu était injecté un jour, il ne pourrait ni s'exécuter ni faire sortir la moindre donnée.
function buildPage(file) {
  const html = fs.readFileSync(path.join(__dirname, file), 'utf8');
  return html.replace(/<link rel="stylesheet" href="(\/css\/(?:invitation|soiree)\.css)(?:\?[^"]*)?">/, (m, href) => '<style>' + fs.readFileSync(path.join(__dirname, href), 'utf8') + '</style>');
}
function pageCsp(html) {
  const hashes = re => [...html.matchAll(re)].map(m => "'sha256-" + crypto.createHash('sha256').update(m[1], 'utf8').digest('base64') + "'");
  return ["default-src 'none'", "script-src 'self' " + hashes(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi).join(' '), "script-src-attr 'none'",
    "style-src 'self' " + hashes(/<style[^>]*>([\s\S]*?)<\/style>/gi).join(' '), "img-src 'self' data:", "font-src 'self'", "connect-src 'self'", "manifest-src 'self'",
    "form-action 'self'", "base-uri 'none'", "frame-ancestors 'none'", "object-src 'none'", 'upgrade-insecure-requests'].join('; ');
}
const PAGES = {};
for (const [url, file] of [['/soiree', 'soiree.html'], ['/invitation', 'invitation.html']]) {
  try { const html = buildPage(file); PAGES[url] = { html, csp: pageCsp(html) }; }
  catch (e) { console.error('[Sécurité] page ' + file + ' non préparée :', safeMsg(e)); }
}
app.use(['/soiree', '/soiree.html', '/invitation', '/invitation.html'], (req, res, next) => {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive'); res.setHeader('Cache-Control', 'no-cache');
  const url = req.baseUrl.replace(/\.html$/, ''), page = PAGES[url];
  if (page) res.setHeader('Content-Security-Policy', page.csp);
  if (page && req.baseUrl === url && (req.method === 'GET' || req.method === 'HEAD')) return res.type('html').send(page.html);
  next();                                                                                           // « .html » : redirigé vers l'adresse propre par la règle suivante
});
const KEEP_HTML   = new Set(['index', '404', 'admin', 'merci-devis', 'confirmation', 'rdv-confirmation', 'care-report', 'cancel']);
const CLEAN_PAGES = new Set(fs.readdirSync(__dirname).filter(f => /^[a-z0-9][a-z0-9-]*\.html$/i.test(f)).map(f => f.slice(0, -5).toLowerCase()).filter(n => !KEEP_HTML.has(n)));
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const m = /^\/([a-z0-9][a-z0-9-]*)(\.html|\/)?$/i.exec(req.path);
  const name = m && m[1].toLowerCase();
  if (!m || !CLEAN_PAGES.has(name)) return next();
  if (m[2] || name !== m[1]) {
    const q = req.originalUrl.indexOf('?');
    return res.redirect(301, '/' + name + (q > -1 ? req.originalUrl.slice(q) : ''));
  }
  res.sendFile(path.join(__dirname, name + '.html'));
});

app.get('/.well-known/security.txt', (req, res) => {
  res.type('text/plain; charset=utf-8').send(
    'Contact: mailto:reyceatelier@gmail.com\n' +
    'Expires: 2027-11-10T00:00:00.000Z\n' +
    'Preferred-Languages: fr, en\n' +
    'Canonical: https://www.reyce.fr/.well-known/security.txt\n');
});

// ── Page introuvable ──────────────────────────────────────────
// Une adresse de page inconnue demandée par un navigateur ou un moteur de recherche (GET/HEAD qui accepte du HTML)
// reçoit la vraie page 404.html, avec le statut 404 : menu, liens utiles, au lieu d'une page blanche « Not found ».
// L'API et les fichiers (/assets, /css, /js) gardent une réponse 404 en texte brut : pas 25 Ko de HTML à la place
// d'une image, d'une feuille de style ou d'une réponse JSON manquante.
const PAGE_404 = path.join(__dirname, '404.html');
function sendNotFound(req, res) {
  const isPage = (req.method === 'GET' || req.method === 'HEAD')
    && /text\/html/i.test(String(req.headers.accept || ''))
    && !/^\/(?:api|assets|css|js)(?:\/|$)/i.test(req.path);
  if (isPage) return res.status(404).sendFile(PAGE_404);
  return res.status(404).type('text/plain').send('Not found');
}

const PUBLIC_DIRS  = ['assets', 'css', 'js'];
const PUBLIC_FILES = ['robots.txt', 'sitemap.xml', 'llms.txt', 'favicon.ico'];   // favicon.ico : Google et les navigateurs le demandent à la racine
app.use((req, res, next) => {
  const notFound = () => sendNotFound(req, res);
  // Le chemin est décodé et normalisé AVANT tout contrôle, exactement comme le fait express.static. Auparavant seul le premier
  // segment brut était lu : « /assets/..%2fserver.js » (ou « %2e%2e ») passait pour « assets » alors qu'il désigne server.js,
  // et le code du serveur, le schéma de la base et les documents internes étaient téléchargeables. Tout chemin contenant
  // « .. », une barre oblique inverse ou un octet nul est refusé d'emblée, y compris sous /api/.
  let reqPath;
  try { reqPath = decodeURIComponent(req.path); } catch (e) { return notFound(); }
  if (/[\0\\]/.test(reqPath) || reqPath.split('/').includes('..')) return notFound();
  reqPath = path.posix.normalize(reqPath);
  // Toute requête vers /api/... est gérée plus bas dans ce fichier — ce
  // filtre ne concerne que la diffusion de fichiers statiques, jamais l'API.
  if (reqPath.startsWith('/api/')) return next();
  const first = reqPath.replace(/^\/+/, '').split('/')[0];
  const isPublicDir  = PUBLIC_DIRS.includes(first);
  const isPublicFile = PUBLIC_FILES.includes(first) || reqPath === '/' || /^\/[a-z0-9][a-z0-9-]*\.html$/i.test(reqPath);
  if (isPublicDir || isPublicFile) return next();
  return notFound();
});
// Cache navigateur. Sans lui, express.static envoie max-age=0 : chaque visite
// retélécharge toutes les images, le CSS et le JS (mesuré en production).
//  - images, polices, vidéos : 7 jours (une photo remplacée sous le même nom
//    met au plus une semaine à se propager ; renommer le fichier l'évite)
//  - CSS et JS : 1 h puis revalidation par ETag, car non empreints — un
//    correctif doit atteindre les visiteurs rapidement
//  - pages HTML : inchangées (max-age=0), un changement de contenu est immédiat
// L'accueil s'affiche sur « / » : /index.html (ancien lien, favoris, moteurs de recherche) y renvoie en 301.
// L'espace d'administration ne doit jamais être indexé ni mis en cache.
app.use('/admin.html', (req, res, next) => { res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.setHeader('Cache-Control', 'no-store'); next(); });
app.get('/index.html', (req, res) => {
  const q = req.url.indexOf('?');
  res.redirect(301, '/' + (q > -1 ? req.url.slice(q) : ''));
});

const staticOpts = {
  setHeaders(res, filePath) {
    // Le logo est affiché dans les e-mails envoyés aux clients : il doit pouvoir être
    // chargé depuis une autre origine (helmet envoie same-origin par défaut).
    if (/[\\/]assets[\\/]images[\\/]logo\.png$/.test(filePath)) {
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    }
    if (/[\\/](?:(?:soiree|invitation)\.(?:css|js))$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');   // la page d'invitation et ses fichiers évoluent ensemble : jamais de feuille de style périmée
    } else if (/\.(?:avif|webp|jpe?g|png|gif|svg|ico|woff2?|mp4|webm)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (/\.(?:css|js)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
    }
  },
};
// Deuxième verrou, indépendant du filtre ci-dessus : chaque dossier public a sa propre racine (impossible d'en sortir),
// et la racine du dépôt ne sert que les pages « .html » et les quatre fichiers publics, jamais un chemin à plusieurs niveaux.
for (const d of PUBLIC_DIRS) app.use('/' + d, express.static(path.join(__dirname, d), staticOpts));
const rootStatic = express.static(path.join(__dirname), staticOpts);
const ROOT_OK = new RegExp('^/(?:[a-z0-9][a-z0-9-]*\\.html|' + PUBLIC_FILES.map(f => f.replace(/\./g, '\\.')).join('|') + ')?$', 'i');
app.use((req, res, next) => ROOT_OK.test(req.path) ? rootStatic(req, res, next) : next());

// ============================================================
// Routes API
// ============================================================

// ============================================================
// Leads : demandes reçues par le site (devis, messages) — pipeline du CRM
// ============================================================
// Chaque demande est enregistrée en base AVANT l'envoi de l'e-mail : si Gmail est indisponible,
// la demande n'est pas perdue. Stockage : table EventLog (type « lead »), sans migration ; le
// champ payload contient la fiche complète (coordonnées, véhicule, source, statut, notes, historique).
const LEAD_STATUSES = ['new', 'to_call', 'contacted'];
const clipText = (v, n) => cleanText(v, n, true);

// Source écrite par les formulaires : « Landing ppf (ppf.html) | cible=neuve | utm_source=… » ou
// « Rendez-vous en ligne (rendez-vous.html) | prestations=ppf | utm_source=… · utm_medium=… ».
function parseSource(source) {
  const out = { page: '', utm_source: '', utm_medium: '', utm_campaign: '', utm_content: '', utm_term: '', gclid: '', prestations: '' };
  const parts = String(source || '').split(/\s[|·]\s/).map(x => x.trim()).filter(Boolean);
  if (parts.length && !parts[0].includes('=')) out.page = parts[0].slice(0, 120);
  for (const part of parts) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const k = part.slice(0, i).trim().toLowerCase(), v = part.slice(i + 1).trim();
    if (k in out && k !== 'page') out[k] = v.slice(0, 160);
  }
  return out;
}
function channelLabel(a) {
  if (a.utm_source) return a.utm_source + (a.utm_medium ? ' / ' + a.utm_medium : '');
  if (a.gclid) return 'Google Ads';
  return 'Site (sans campagne)';
}
async function recordLead({ kind, firstName, lastName, email, phone, vehicleInfo, subject, message, source, photos }) {
  try {
    const attr = parseSource(source);
    const now = new Date().toISOString();
    await prisma.eventLog.create({
      data: {
        type: 'lead',
        payload: {
          kind, origin: 'site',
          firstName: clipText(firstName, 80), lastName: clipText(lastName, 80),
          email: clipText(email, 160).toLowerCase(), phone: clipText(phone, 40),
          vehicle: clipText(vehicleInfo, 160), subject: clipText(subject, 200), message: clipText(message, 4000),
          source: clipText(source, 600), attribution: attr, channel: channelLabel(attr),
          photos: Number(photos) || 0,
          status: 'new', archived: false, notes: [], history: [{ at: now, to: 'new' }]
        }
      }
    });
  } catch (err) {
    console.error('[Lead] enregistrement impossible :', safeMsg(err));
  }
}

// ── Contact / Devis ──────────────────────────────────────────
app.use('/api/contact', formLimiter, express.json());
app.post('/api/contact', async (req, res) => {
  const { type, firstName, lastName, email, phone, subject, message, source, vehicleInfo } = req.body;

  if (!email || !firstName) {
    return res.status(400).json({ error: 'Champs obligatoires manquants' });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Adresse email invalide' });
  }

  const isPro = type === 'devis' && /professionnel/i.test(String(subject || ''));
  await recordLead({ kind: isPro ? 'pro' : (type === 'devis' ? 'devis' : 'message'), firstName, lastName, email, phone, vehicleInfo, subject, message, source });

  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_REFRESH_TOKEN) {
    console.log('[Contact] Variables Gmail OAuth2 manquantes — email ignoré');
    return res.json({ ok: true });
  }

  const ownerEmail = process.env.OWNER_EMAIL || 'reyceatelier@gmail.com';

  const safeFirst = escapeHtml(firstName), safeLast = escapeHtml(lastName);
  const isDevis   = type === 'devis';
  const cibleLbl = { tesla: 'Tesla', neuve: 'Voiture neuve', sportive: 'Sportive' }[cibleFromSource(source)];
  const subjectLine = isDevis
    ? `[Devis${cibleLbl ? ' ' + cibleLbl : ''}] ${subject || 'Demande de devis'} — ${firstName} ${lastName}`
    : `[Contact] ${subject || 'Message'} — ${firstName} ${lastName}`;

  const vehicleBlock = vehicleInfo
    ? `<tr><td class="lbl">Véhicule</td><td>${escapeHtml(vehicleInfo)}</td></tr>` : '';
  const sourceBlock  = source
    ? `<tr><td class="lbl">Source</td><td>${escapeHtml(source)}</td></tr>` : '';
  const subjectBlock = subject
    ? `<tr><td class="lbl">Objet</td><td>${escapeHtml(subject)}</td></tr>` : '';
  const messageBlock = message
    ? `<tr><td class="lbl">Message</td><td style="white-space:pre-wrap">${escapeHtml(message)}</td></tr>` : '';

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  body{background:#080808;margin:0;padding:40px 20px;font-family:sans-serif;}
  .wrap{max-width:560px;margin:0 auto;background:#111;padding:40px;color:#e0e0e0;}
  .logo{font-size:18px;font-weight:600;letter-spacing:.3em;text-transform:uppercase;color:#fff;margin-bottom:32px;}
  .badge{display:inline-block;background:#1a1a1a;border:1px solid #2a2a2a;padding:5px 12px;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#bfc8d0;margin-bottom:28px;}
  table{width:100%;border-collapse:collapse;margin-bottom:24px;}
  td{padding:10px 0;border-bottom:1px solid #1e1e1e;font-size:13px;line-height:1.6;}
  .lbl{color:#666;font-size:11px;letter-spacing:.12em;text-transform:uppercase;width:36%;vertical-align:top;padding-top:12px;}
  .reply{display:block;text-align:center;padding:12px 28px;background:#fff;color:#080808;font-size:11px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;text-decoration:none;margin-top:32px;}
  .foot{font-size:11px;color:#444;text-align:center;margin-top:32px;}
</style></head><body>
<div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <div class="badge">${isDevis ? 'Demande de devis' : 'Message de contact'}</div>
  <table>
    <tr><td class="lbl">Nom</td><td>${safeFirst} ${safeLast}</td></tr>
    <tr><td class="lbl">Email</td><td>${escapeHtml(email)}</td></tr>
    <tr><td class="lbl">Téléphone</td><td>${escapeHtml(phone) || '—'}</td></tr>
    ${vehicleBlock}${subjectBlock}${sourceBlock}${messageBlock}
  </table>
  <p style="text-align:center;font-size:12px;color:#666;">Répondre directement à cet email pour contacter ${safeFirst}</p>
  <p class="foot">Reçu via le site www.reyce.fr</p>
</div></body></html>`;

  console.log(`[Contact] Envoi → to: ${ownerEmail}`);
  try {
    await sendEmail(ownerEmail, subjectLine, html, null, { replyTo: email });
    console.log('[Contact] ✓ Email envoyé');
    res.json({ ok: true });
    if (isDevis) sendLeadAck(email, firstName, vehicleInfo, source, subject);
  } catch (err) {
    console.error('[Contact] ✗ Erreur d\'envoi :', safeMsg(err));
    res.status(500).json({ error: 'Envoi impossible pour le moment. Réessayez dans un instant ou appelez-nous au 07 63 00 43 85.' });
  }
});

// ============================================================
// Demande de devis "projet" avec photos jointes (jusqu'à 3)
// ============================================================
app.post('/api/devis-photos', formLimiter, upload.array('photos', 3), async (req, res) => {
  const { firstName, lastName, email, phone, subject, message, vehicleInfo, source } = req.body;

  if (!email || !firstName) {
    return res.status(400).json({ error: 'Champs obligatoires manquants' });
  }
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Adresse email invalide' });
  }
  const uploaded = Array.isArray(req.files) ? req.files : [];
  if (uploaded.some(f => !imageKind(f))) {
    return res.status(400).json({ error: 'Seules les photos (JPEG, PNG, WebP ou HEIC) sont acceptées.' });
  }

  await recordLead({ kind: 'devis', firstName, lastName, email, phone, vehicleInfo, subject, message, source, photos: Array.isArray(req.files) ? req.files.length : 0 });

  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_REFRESH_TOKEN) {
    console.log('[Devis photos] Variables Gmail OAuth2 manquantes — email ignoré');
    return res.json({ ok: true });
  }

  const ownerEmail = process.env.OWNER_EMAIL || 'reyceatelier@gmail.com';
  const safeFirst = escapeHtml(firstName), safeLast = escapeHtml(lastName);
  const cibleLbl = { tesla: 'Tesla', neuve: 'Voiture neuve', sportive: 'Sportive' }[cibleFromSource(source)];
  const subjectLine = `[Devis${cibleLbl ? ' ' + cibleLbl : ''}] ${subject || 'Discuter d\'un projet'} — ${firstName} ${lastName || ''}`.trim();

  const files = Array.isArray(req.files) ? req.files : [];
  const photoNote = files.length
    ? `<tr><td class="lbl">Photos</td><td>${files.length} photo${files.length > 1 ? 's' : ''} jointe${files.length > 1 ? 's' : ''}</td></tr>` : '';
  const vehicleBlock = vehicleInfo
    ? `<tr><td class="lbl">Véhicule</td><td>${escapeHtml(vehicleInfo)}</td></tr>` : '';
  const messageBlock = message
    ? `<tr><td class="lbl">Message</td><td style="white-space:pre-wrap">${escapeHtml(message)}</td></tr>` : '';
  const sourceBlock = source
    ? `<tr><td class="lbl">Source</td><td>${escapeHtml(source)}</td></tr>` : '';

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  body{background:#080808;margin:0;padding:40px 20px;font-family:sans-serif;}
  .wrap{max-width:560px;margin:0 auto;background:#111;padding:40px;color:#e0e0e0;}
  .logo{font-size:18px;font-weight:600;letter-spacing:.3em;text-transform:uppercase;color:#fff;margin-bottom:32px;}
  .badge{display:inline-block;background:#1a1a1a;border:1px solid #2a2a2a;padding:5px 12px;font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#bfc8d0;margin-bottom:28px;}
  table{width:100%;border-collapse:collapse;margin-bottom:24px;}
  td{padding:10px 0;border-bottom:1px solid #1e1e1e;font-size:13px;line-height:1.6;}
  .lbl{color:#666;font-size:11px;letter-spacing:.12em;text-transform:uppercase;width:36%;vertical-align:top;padding-top:12px;}
  .foot{font-size:11px;color:#444;text-align:center;margin-top:32px;}
</style></head><body>
<div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <div class="badge">Demande de devis — projet</div>
  <table>
    <tr><td class="lbl">Nom</td><td>${safeFirst} ${safeLast || ''}</td></tr>
    <tr><td class="lbl">Email</td><td>${escapeHtml(email)}</td></tr>
    <tr><td class="lbl">Téléphone</td><td>${escapeHtml(phone) || '—'}</td></tr>
    ${vehicleBlock}${messageBlock}${photoNote}${sourceBlock}
  </table>
  <p style="text-align:center;font-size:12px;color:#666;">Répondre directement à cet email pour contacter ${safeFirst}</p>
  <p class="foot">Reçu via le site www.reyce.fr</p>
</div></body></html>`;

  const attachments = files.map((f, i) => {
    const kind = imageKind(f);
    return { filename: `photo-${i + 1}.${kind.ext}`, contentType: kind.mime, buffer: f.buffer };
  });

  console.log(`[Devis photos] Envoi → to: ${ownerEmail} (${files.length} photo(s))`);
  try {
    await sendEmail(ownerEmail, subjectLine, html, attachments, { replyTo: email });
    console.log('[Devis photos] ✓ Email envoyé');
    res.json({ ok: true });
    sendLeadAck(email, firstName, vehicleInfo, source, subject);
  } catch (err) {
    console.error('[Devis photos] ✗ Erreur :', safeMsg(err));
    res.status(500).json({ error: 'Envoi impossible pour le moment. Réessayez dans un instant ou appelez-nous au 07 63 00 43 85.' });
  }
});

app.get('/api/slots', async (req, res) => {
  const { service, date } = req.query;

  if (!service || !date || !SERVICES[service]) {
    return res.status(400).json({ error: 'Paramètres invalides' });
  }

  const catalog = await getServiceCatalog();
  if (!catalog[service].active) return res.json({ all: slotGrid(), slots: [], closed: 'inactive' });

  if (date < parisNow().ymd) return res.json({ all: [], slots: [], closed: 'past' });

  res.json(await availableSlots(service, date));
});

// Modèle de véhicule non reconnu par la base embarquée : on journalise la
// saisie (et le gabarit finalement choisi par le client) pour enrichir la
// base plus tard. Aucune donnée personnelle, aucun blocage du parcours —
// l'écriture est volontairement "best effort" : elle ne doit jamais faire
// échouer la réservation en cours.
app.post('/api/vehicle-unknown', publicLimiter, express.json({ limit: '4kb' }), async (req, res) => {
  const query = typeof req.body?.query === 'string' ? cleanText(req.body.query, 120) : '';
  const category = typeof req.body?.category === 'string' ? cleanText(req.body.category, 40) : null;
  if (!query) return res.status(400).json({ error: 'Saisie manquante' });
  try {
    await prisma.eventLog.create({
      data: { type: 'vehicle_unknown', payload: { query, category } }
    });
  } catch (err) {
    console.error('[Vehicule] Journalisation impossible :', safeMsg(err));
  }
  res.json({ ok: true });
});

// Lecture publique d'un tarif "sur devis" affiché côté site (ex. Car Staging),
// pour que le prix reste centralisé dans le catalogue de prestations (éditable
// depuis l'admin) au lieu d'être codé en dur dans le JS du site public.
// Liste blanche volontairement restreinte : ne pas exposer tout le catalogue
// (acomptes, durées internes) à n'importe quel visiteur.
const PUBLIC_PRICING_IDS = ['car-staging'];
app.get('/api/public/pricing/:id', async (req, res) => {
  const { id } = req.params;
  if (!PUBLIC_PRICING_IDS.includes(id) || !SERVICES[id]) {
    return res.status(404).json({ error: 'Tarif introuvable' });
  }
  const catalog = await getServiceCatalog();
  res.json({ id, priceCents: catalog[id].priceCents });
});

// Réponse à une réservation qui échoue. Un conflit de créneau reste un 409 ; toute autre
// erreur est journalisée en entier (elle n'est plus déguisée en « créneau réservé ») et la
// demande est transmise par e-mail à l'atelier pour qu'aucun client ne soit perdu.
async function bookingFailure(res, err, ctx) {
  if (isSlotConflict(err)) {
    console.error('[Booking] Conflit de créneau :', safeMsg(err));
    return res.status(409).json({ error: 'Ce créneau vient d\'être réservé. Veuillez choisir un autre horaire.' });
  }
  console.error('[Booking] ERREUR TECHNIQUE (pas un conflit) :', safeMsg(err));
  let transmitted = false;
  try { transmitted = await notifyOwnerBookingFailure(ctx, err); } catch (e) { console.error('[Booking] Alerte atelier impossible :', safeMsg(e)); }
  return res.status(503).json({
    error: transmitted
      ? 'Un problème technique empêche l\'enregistrement automatique de votre réservation, mais votre demande a bien été transmise à l\'atelier, qui vous confirme le créneau directement.'
      : 'Un problème technique empêche l\'enregistrement de votre réservation. Appelez-nous au 07 63 00 43 85 ou écrivez-nous sur WhatsApp : nous vous réservons le créneau.',
    technical: true
  });
}
async function notifyOwnerBookingFailure(ctx, err) {
  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_REFRESH_TOKEN) return false;
  const c = ctx.client || {};
  const rows = [['Nom', `${c.firstName || ''} ${c.lastName || ''}`.trim()], ['Téléphone', c.phone], ['E-mail', c.email],
    ['Prestation', ctx.svcName || ctx.service], ['Véhicule', [ctx.vehicleType, ctx.vehicleModel].filter(Boolean).join(' — ')],
    ['Date', ctx.date], ['Heure', ctx.time], ['Erreur technique', String(err && err.message || err).slice(0, 300)]]
    .filter(r => r[1]).map(r => `<tr><td style="padding:8px 0;color:#666;font-size:11px;text-transform:uppercase;width:36%">${escapeHtml(r[0])}</td><td style="padding:8px 0;color:#e0e0e0;font-size:13px">${escapeHtml(r[1])}</td></tr>`).join('');
  const html = `<!DOCTYPE html><html><body style="background:#080808;margin:0;padding:32px 16px;font-family:sans-serif"><div style="max-width:560px;margin:0 auto;background:#111;padding:32px;color:#e0e0e0">
<p style="font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#e0a040;margin:0 0 20px">Réservation non enregistrée — à rappeler</p>
<p style="font-size:14px;line-height:1.7;margin:0 0 20px">Un client a voulu réserver en ligne, mais l'enregistrement a échoué pour une raison technique. <strong>Rappelez-le pour confirmer le créneau.</strong></p>
<table style="width:100%;border-collapse:collapse">${rows}</table></div></body></html>`;
  const owner = process.env.OWNER_EMAIL || 'reyceatelier@gmail.com';
  await sendEmail(owner, `[Réservation à confirmer] ${ctx.svcName || ctx.service} — ${c.firstName || ''} ${c.lastName || ''} · ${ctx.date} ${ctx.time}`.trim(), html, null, { replyTo: c.email });
  return true;
}

app.use('/api/create-checkout-session', bookingLimiter, express.json());
app.post('/api/create-checkout-session', async (req, res) => {
  let { service, vehicleType, vehicleModel, tintOption, date, time, paymentType, opts } = req.body;
  const client = cleanClient(req.body.client);
  vehicleType  = Object.prototype.hasOwnProperty.call(GABARIT_SUPP_CENTS, vehicleType) ? vehicleType : undefined;
  vehicleModel = vehicleModel ? cleanText(vehicleModel, 120) : undefined;
  tintOption   = tintOption ? cleanText(tintOption, 60) : undefined;

  if (!SERVICES[service])
    return res.status(400).json({ error: 'Prestation invalide' });
  if (!date || !time)
    return res.status(400).json({ error: 'Date et créneau obligatoires' });
  if (!client?.email || !client?.firstName || !client?.lastName || !client?.phone)
    return res.status(400).json({ error: 'Coordonnées incomplètes' });
  if (!isValidEmail(client.email))
    return res.status(400).json({ error: 'Adresse email invalide' });
  // Le créneau demandé doit appartenir aux horaires d'ouverture : sans ce
  // contrôle, un appel direct à l'API pourrait poser un rendez-vous un
  // dimanche à 3 h du matin.
  if (!isOpenDay(date))
    return res.status(400).json({ error: 'L\'atelier est ouvert à la réservation du lundi au samedi.' });
  if (!slotGrid().includes(time))
    return res.status(400).json({ error: 'Créneau indisponible : les arrivées se font entre 09:00 et 19:00.' });
  if (isSlotPast(date, time))
    return res.status(400).json({ error: 'Ce créneau est déjà passé. Choisissez un autre horaire.' });

  const catalog = await getServiceCatalog();
  if (!catalog[service].active)
    return res.status(400).json({ error: 'Cette prestation n\'est plus disponible à la réservation en ligne' });

  const svc          = catalog[service];
  const isFull       = paymentType === 'full';
  const suppCents    = GABARIT_SUPP_CENTS[vehicleType] || 0;
  const optsCents    = computeOptsCents(service, opts);
  const fullCents    = svc.priceCents + suppCents + optsCents;
  const amountCents  = isFull ? fullCents : svc.depositCents;
  const productName  = isFull ? `Paiement complet — ${svc.name}` : `Acompte — ${svc.name}`;
  const bookingData = { service, vehicleType, vehicleModel, tintOption, date, time, client, paymentType: paymentType || 'deposit' };

  // Pose une réservation "en attente de paiement" avant de créer la session
  // Stripe : la contrainte EXCLUDE de la base rejette immédiatement toute
  // tentative concurrente sur le même créneau (double-réservation impossible
  // même en cas de deux requêtes simultanées).
  let hold;
  try {
    hold = await holdSlot({
      service, svc, date, time, vehicleType, vehicleModel, tintOption, client,
      paymentType: paymentType || 'deposit',
      totalCents:   fullCents,
      depositCents: svc.depositCents
    });
  } catch (err) {
    return bookingFailure(res, err, { service, svcName: svc.name, vehicleType, vehicleModel, date, time, client });
  }

  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{
        price_data: {
          currency:     'eur',
          product_data: {
            name:        productName,
            description: [`Rendez-vous : ${date} à ${time}`, vehicleType, vehicleModel]
              .filter(Boolean).join(' · ')
          },
          unit_amount: amountCents
        },
        quantity: 1
      }],
      mode:           'payment',
      customer_email: client.email,
      locale:         'fr',
      success_url:    `${process.env.BASE_URL}/confirmation.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:     `${process.env.BASE_URL}/rendez-vous`,
      metadata: {
        bookingType: 'reyce',
        bookingData: JSON.stringify(bookingData)
      }
    });

    await attachStripeSession(hold.id, session.id);
    res.json({ url: session.url });
  } catch (err) {
    console.error('[Stripe] Erreur :', safeMsg(err));
    await releaseHold(hold.id);
    res.status(500).json({ error: 'Erreur lors de la création du paiement. Réessayez.' });
  }
});

// Réservation directe sans paiement en ligne (acompte/Stripe désactivés) :
// le créneau est bloqué et confirmé immédiatement, comme le ferait le
// webhook Stripe, mais sans étape de paiement.
app.use('/api/create-booking', bookingLimiter, express.json());
app.post('/api/create-booking', async (req, res) => {
  let { service, vehicleType, vehicleModel, tintOption, date, time,  opts } = req.body;
  const client = cleanClient(req.body.client);
  vehicleType  = Object.prototype.hasOwnProperty.call(GABARIT_SUPP_CENTS, vehicleType) ? vehicleType : undefined;
  vehicleModel = vehicleModel ? cleanText(vehicleModel, 120) : undefined;
  tintOption   = tintOption ? cleanText(tintOption, 60) : undefined;

  if (!SERVICES[service])
    return res.status(400).json({ error: 'Prestation invalide' });
  if (!date || !time)
    return res.status(400).json({ error: 'Date et créneau obligatoires' });
  if (!client?.email || !client?.firstName || !client?.lastName || !client?.phone)
    return res.status(400).json({ error: 'Coordonnées incomplètes' });
  if (!isValidEmail(client.email))
    return res.status(400).json({ error: 'Adresse email invalide' });
  // Le créneau demandé doit appartenir aux horaires d'ouverture : sans ce
  // contrôle, un appel direct à l'API pourrait poser un rendez-vous un
  // dimanche à 3 h du matin.
  if (!isOpenDay(date))
    return res.status(400).json({ error: 'L\'atelier est ouvert à la réservation du lundi au samedi.' });
  if (!slotGrid().includes(time))
    return res.status(400).json({ error: 'Créneau indisponible : les arrivées se font entre 09:00 et 19:00.' });
  if (isSlotPast(date, time))
    return res.status(400).json({ error: 'Ce créneau est déjà passé. Choisissez un autre horaire.' });

  const catalog = await getServiceCatalog();
  if (!catalog[service].active)
    return res.status(400).json({ error: 'Cette prestation n\'est plus disponible à la réservation en ligne' });

  const svc         = catalog[service];
  const suppCents   = GABARIT_SUPP_CENTS[vehicleType] || 0;
  const optsCents   = computeOptsCents(service, opts);
  const totalCents  = svc.priceCents + suppCents + optsCents;

  let booking;
  try {
    booking = await createDirectBooking({ service, svc, date, time, vehicleType, vehicleModel, tintOption, client, totalCents });
  } catch (err) {
    return bookingFailure(res, err, { service, svcName: svc.name, vehicleType, vehicleModel, date, time, client });
  }

  const data = { service, vehicleType, vehicleModel, tintOption, date, time, client, paymentType: 'on_site', totalCents };

  upsertClientFromGuest(client).catch(() => {});
  sendConfirmationEmails(data, svc).catch(err => console.error('[Email] Erreur post-réservation :', safeMsg(err)));
  syncCalendarForBooking(booking.stripeSessionId, data, svc).catch(err => console.error('[Calendar] Erreur post-réservation :', safeMsg(err)));
  if (client.phone) {
    const smsBody = `REYCE — Votre réservation est confirmée.\n${svc.name} · ${formatDate(date)} à ${time}\nAtelier : 47 chemin du Pras, La Mulatière`;
    sendSMS(client.phone, smsBody).catch(err => console.error('[SMS] Erreur post-réservation :', safeMsg(err)));
  }

  res.json({ ok: true, sessionId: booking.stripeSessionId });
});

// Données renvoyées à la page de confirmation : uniquement ce qu'elle affiche (jamais l'e-mail, le téléphone,
// les notes du client ni les notes internes de l'atelier).
function publicBooking(b, extra) {
  const c = b.client || {};
  return Object.assign({
    sessionId: b.sessionId, service: b.service, serviceName: b.serviceName,
    vehicleType: b.vehicleType, vehicleModel: b.vehicleModel, tintOption: b.tintOption,
    date: b.date, time: b.time, durationMin: b.durationMin, totalCents: b.totalCents, paymentType: b.paymentType,
    client: { firstName: c.firstName, lastName: c.lastName }
  }, extra || {});
}
app.get('/api/booking/:sessionId', async (req, res) => {
  const { sessionId } = req.params;
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(sessionId)) return res.status(404).json({ error: 'Réservation introuvable' });

  // Réservation directe (sans Stripe) : les infos sont en base, pas côté Stripe.
  if (sessionId.startsWith('local_')) {
    const booking = await findBookingBySessionId(sessionId);
    if (!booking) return res.status(404).json({ error: 'Réservation introuvable' });
    return res.json(publicBooking(booking, { paymentStatus: 'on_site', depositAmount: 0 }));
  }

  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);

    if (!session || session.metadata?.bookingType !== 'reyce')
      return res.status(404).json({ error: 'Réservation introuvable' });

    const data = JSON.parse(session.metadata.bookingData);
    const svc  = SERVICES[data.service];

    res.json(publicBooking({ ...data, serviceName: svc?.name || data.service, sessionId: session.id, durationMin: svc?.durationMin },
      { depositAmount: (svc?.depositCents || 0) / 100, paymentStatus: session.payment_status }));
  } catch {
    res.status(404).json({ error: 'Réservation introuvable' });
  }
});

// ============================================================
// Admin API
// ============================================================
// ── Session d'administration ──────────────────────────────────
// Le mot de passe (la variable ADMIN_TOKEN) n'est saisi qu'une fois par appareil : le serveur répond
// par un cookie signé (HttpOnly, SameSite=Strict, Secure en HTTPS), valable 30 jours. Changer
// ADMIN_TOKEN invalide toutes les sessions. L'en-tête x-admin-token reste accepté (scripts, tests).
if (process.env.ADMIN_TOKEN && process.env.ADMIN_TOKEN.length < 16) {
  console.warn('[Sécurité] ADMIN_TOKEN fait moins de 16 caractères : choisissez un mot de passe plus long (Railway > Variables).');
}
const ADMIN_COOKIE = 'reyce_admin';
const ADMIN_SESSION_MS = 30 * 24 * 60 * 60 * 1000;
function sameSecret(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function adminTokenMatches(given) {
  const expected = process.env.ADMIN_TOKEN;
  return !!expected && typeof given === 'string' && given.length > 0 && sameSecret(given, expected);
}
function adminSessionSig(exp) {
  return crypto.createHmac('sha256', 'admin-session|' + (process.env.ADMIN_TOKEN || '')).update(String(exp)).digest('base64url');
}
function signAdminSession(expMs) { return `${expMs}.${adminSessionSig(expMs)}`; }
function verifyAdminSession(value) {
  if (!process.env.ADMIN_TOKEN || typeof value !== 'string') return false;
  const [exp, sig] = value.split('.');
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return sameSecret(sig, adminSessionSig(exp));
}
function readCookie(req, name) {
  const h = req.headers.cookie;
  if (!h) return null;
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; } }
  }
  return null;
}
function requireAdmin(req, res, next) {
  if (adminTokenMatches(req.headers['x-admin-token']) || verifyAdminSession(readCookie(req, ADMIN_COOKIE))) return next();
  return res.status(401).json({ error: 'Non autorisé' });
}

// Connexion / déconnexion / état de la session : déclarées avant le garde requireAdmin.
app.post('/api/admin/login', adminLimiter, express.json(), async (req, res) => {
  const { password, remember } = req.body || {};
  if (!adminTokenMatches(password)) {
    await new Promise(r => setTimeout(r, 700));
    return res.status(401).json({ error: 'Mot de passe incorrect.' });
  }
  const attrs = [`${ADMIN_COOKIE}=${encodeURIComponent(signAdminSession(Date.now() + ADMIN_SESSION_MS))}`, 'Path=/api/admin', 'HttpOnly', 'SameSite=Strict'];
  if (remember !== false) attrs.push(`Max-Age=${Math.floor(ADMIN_SESSION_MS / 1000)}`); // sinon : cookie de session, effacé à la fermeture du navigateur
  if (req.secure) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Path=/api/admin; HttpOnly; SameSite=Strict; Max-Age=0`);
  res.json({ ok: true });
});
app.get('/api/admin/session', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ authenticated: verifyAdminSession(readCookie(req, ADMIN_COOKIE)) });
});

// Protection CSRF supplémentaire (en plus du cookie SameSite=Strict) : une requête qui modifie des données
// d'administration ne peut pas venir d'un autre site. Les scripts sans en-tête Origin (tests, curl) restent acceptés.
app.use('/api/admin', (req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return res.status(403).json({ error: 'Origine refusée.' });
  const origin = req.headers.origin;
  if (origin) {
    let ok = false;
    try { ok = new URL(origin).host === (req.headers['x-forwarded-host'] || req.headers.host); } catch (e) { ok = false; }
    if (!ok) return res.status(403).json({ error: 'Origine refusée.' });
  }
  next();
});

// Limite de taille relevée pour les photos du Care Report (data URLs) —
// doit être déclarée avant le express.json() générique de /api/admin.
app.use('/api/admin/care-report', express.json({ limit: '12mb' }));

app.use('/api/admin', adminLimiter, express.json(), requireAdmin);

// Lister toutes les réservations
app.get('/api/admin/bookings', async (req, res) => {
  const bookings = (await readBookings())
    .sort((a, b) => (a.date + a.time) < (b.date + b.time) ? 1 : -1);
  res.json({ bookings });
});

// Création manuelle d'un rendez-vous (client au téléphone, walk-in...)
app.post('/api/admin/bookings', async (req, res) => {
  const { service, vehicleType, vehicleModel, tintOption, date, time, client, notifyClient } = req.body;

  if (!SERVICES[service])
    return res.status(400).json({ error: 'Prestation invalide' });
  if (!date || !time)
    return res.status(400).json({ error: 'Date et créneau obligatoires' });
  if (!client?.email || !client?.firstName || !client?.lastName || !client?.phone)
    return res.status(400).json({ error: 'Coordonnées incomplètes' });
  if (!isValidEmail(client.email))
    return res.status(400).json({ error: 'Adresse email invalide' });

  const catalog     = await getServiceCatalog();
  const svc         = catalog[service];
  const suppCents   = GABARIT_SUPP_CENTS[vehicleType] || 0;
  const totalCents  = svc.priceCents + suppCents;

  let booking;
  try {
    booking = await createDirectBooking({ service, svc, date, time, vehicleType, vehicleModel, tintOption, client, totalCents });
  } catch (err) {
    if (isSlotConflict(err)) {
      console.error('[Admin] Conflit de réservation manuelle :', safeMsg(err));
      return res.status(409).json({ error: 'Ce créneau est déjà pris.' });
    }
    console.error('[Admin] ERREUR TECHNIQUE à la création manuelle :', safeMsg(err));
    return res.status(500).json({ error: 'Erreur technique : la réservation n\'a pas été enregistrée (' + String(err.message).split('\n').pop().slice(0, 160) + ').' });
  }

  const data = { service, vehicleType, vehicleModel, tintOption, date, time, client, paymentType: 'on_site', totalCents };

  upsertClientFromGuest(client).catch(() => {});
  syncCalendarForBooking(booking.stripeSessionId, data, svc).catch(err => console.error('[Calendar] Erreur post-réservation :', safeMsg(err)));

  if (notifyClient !== false) {
    sendConfirmationEmails(data, svc).catch(err => console.error('[Email] Erreur post-réservation :', safeMsg(err)));
    if (client.phone) {
      const smsBody = `REYCE — Votre réservation est confirmée.\n${svc.name} · ${formatDate(date)} à ${time}\nAtelier : 47 chemin du Pras, La Mulatière`;
      sendSMS(client.phone, smsBody).catch(err => console.error('[SMS] Erreur post-réservation :', safeMsg(err)));
    }
  }

  res.json({ ok: true, sessionId: booking.stripeSessionId });
});

// Catalogue des prestations (prix/durée/acompte/actif éditables)
app.get('/api/admin/services', async (req, res) => {
  const catalog = await getServiceCatalog(true);
  res.json({ services: Object.entries(catalog).map(([id, s]) => ({ id, ...s })) });
});

app.patch('/api/admin/services/:id', async (req, res) => {
  const { id } = req.params;
  if (!SERVICES[id]) return res.status(404).json({ error: 'Prestation introuvable' });

  const { name, priceCents, depositCents, durationMin, active } = req.body;
  const data = {};
  if (name !== undefined) data.name = name;
  if (priceCents !== undefined) data.priceCents = Number(priceCents);
  if (depositCents !== undefined) data.depositCents = Number(depositCents);
  if (durationMin !== undefined) data.durationMin = Number(durationMin);
  if (active !== undefined) data.active = !!active;

  if (Object.values(data).some(v => typeof v === 'number' && (!Number.isFinite(v) || v < 0))) {
    return res.status(400).json({ error: 'Valeurs invalides' });
  }

  await prisma.service.upsert({
    where:  { id },
    update: data,
    create: { id, name: SERVICES[id].name, category: 'nettoyage', durationMin: SERVICES[id].durationMin, priceCents: SERVICES[id].priceCents, depositCents: SERVICES[id].depositCents, ...data }
  });
  await getServiceCatalog(true); // rafraîchit le cache immédiatement
  res.json({ ok: true });
});

// ── Chiffre d'affaires ───────────────────────────────────────
// Les rendez-vous se règlent à l'atelier : amountPaid reste à 0 pour la plupart.
// Le suivi se base donc sur le montant de la prestation (totalCents) :
//  · réalisé  = rendez-vous au statut « Livré » (completed)
//  · à venir  = rendez-vous actifs pas encore livrés
// Les rendez-vous annulés ou absents ne comptent pas.
const REVENUE_OPEN = ['confirmed', 'dropped_off', 'in_progress', 'final_check', 'ready'];
const MOIS_COURTS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const MOIS_LONGS  = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

function ymdAddDays(ymd, n) {
  const d = strToDate(ymd);
  d.setUTCDate(d.getUTCDate() + n);
  return dateToStr(d);
}
function ymdLastDay(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
function ymd(y, m, d) { return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
function ymdMonday(s) {
  const dow = strToDate(s).getUTCDay(); // 0 = dimanche
  return ymdAddDays(s, dow === 0 ? -6 : 1 - dow);
}

// Bornes de la période courante (mois, trimestre, année), de la précédente et découpage en barres.
function revenuePeriod(period, todayYmd) {
  const [y, m] = todayYmd.split('-').map(Number);
  let from, to, prevFrom, prevTo, label, prevLabel, buckets = [];
  if (period === 'year') {
    from = ymd(y, 1, 1); to = ymd(y, 12, 31);
    prevFrom = ymd(y - 1, 1, 1); prevTo = ymd(y - 1, 12, 31);
    label = String(y); prevLabel = String(y - 1);
    for (let k = 1; k <= 12; k++) buckets.push({ label: MOIS_COURTS[k - 1].replace('.', ''), from: ymd(y, k, 1), to: ymd(y, k, ymdLastDay(y, k)) });
  } else if (period === 'quarter') {
    const q = Math.floor((m - 1) / 3), m1 = q * 3 + 1, m3 = q * 3 + 3;
    from = ymd(y, m1, 1); to = ymd(y, m3, ymdLastDay(y, m3));
    const pq = q === 0 ? { yy: y - 1, a: 10, b: 12 } : { yy: y, a: (q - 1) * 3 + 1, b: (q - 1) * 3 + 3 };
    prevFrom = ymd(pq.yy, pq.a, 1); prevTo = ymd(pq.yy, pq.b, ymdLastDay(pq.yy, pq.b));
    label = `T${q + 1} ${y}`; prevLabel = `T${pq.b / 3} ${pq.yy}`;
    for (let w = ymdMonday(from); w <= to; w = ymdAddDays(w, 7)) {
      const [, wm, wd] = w.split('-').map(Number);
      buckets.push({ label: `${wd} ${MOIS_COURTS[wm - 1].replace('.', '')}`, from: w < from ? from : w, to: ymdAddDays(w, 6) > to ? to : ymdAddDays(w, 6) });
    }
  } else {
    period = 'month';
    const last = ymdLastDay(y, m);
    from = ymd(y, m, 1); to = ymd(y, m, last);
    const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
    prevFrom = ymd(py, pm, 1); prevTo = ymd(py, pm, ymdLastDay(py, pm));
    label = `${MOIS_LONGS[m - 1]} ${y}`; prevLabel = `${MOIS_LONGS[pm - 1]} ${py}`;
    for (let d = 1; d <= last; d++) buckets.push({ label: String(d), from: ymd(y, m, d), to: ymd(y, m, d) });
  }
  return { period, from, to, prevFrom, prevTo, label, prevLabel, buckets };
}

function revenueTotals(bookings, from, to) {
  let collectedCents = 0, forecastCents = 0, count = 0;
  for (const b of bookings) {
    if (b.date < from || b.date > to) continue;
    if (b.status === 'completed') { collectedCents += b.totalCents || 0; count++; }
    else if (REVENUE_OPEN.includes(b.status)) { forecastCents += b.totalCents || 0; count++; }
  }
  return { collectedCents, forecastCents, totalCents: collectedCents + forecastCents, count };
}

// Courbe de chiffre d'affaires : une barre par jour (mois), par semaine (trimestre) ou par mois (année).
app.get('/api/admin/revenue', async (req, res) => {
  const today = parisNow().ymd;
  const per = revenuePeriod(String(req.query.period || 'month'), today);
  const bookings = await readBookings();
  const buckets = per.buckets.map(bk => ({ ...bk, ...revenueTotals(bookings, bk.from, bk.to) }));
  const cur  = revenueTotals(bookings, per.from, per.to);
  const prev = revenueTotals(bookings, per.prevFrom, per.prevTo);
  const todayIndex = buckets.findIndex(bk => today >= bk.from && today <= bk.to);
  res.json({ period: per.period, label: per.label, prevLabel: per.prevLabel, from: per.from, to: per.to, today, todayIndex, buckets, ...cur, prevTotalCents: prev.totalCents, prevCount: prev.count });
});

// Vue d'ensemble : compteurs, chiffre d'affaires, RDV du jour/lendemain
app.get('/api/admin/dashboard', async (req, res) => {
  const bookings = await readBookings();
  const active   = bookings.filter(b => !['cancelled', 'no_show'].includes(b.status));

  const todayStr    = parisNow().ymd;
  const tomorrowStr = ymdAddDays(todayStr, 1);
  const in7Str      = ymdAddDays(todayStr, 7);

  const todayList    = active.filter(b => b.date === todayStr).sort((a, b) => a.time < b.time ? -1 : 1);
  const tomorrowList = active.filter(b => b.date === tomorrowStr).sort((a, b) => a.time < b.time ? -1 : 1);
  const upcomingList = active.filter(b => b.date > tomorrowStr && b.date <= in7Str).sort((a, b) => (a.date + a.time) < (b.date + b.time) ? -1 : 1);

  const revenueCents  = active.reduce((s, b) => s + (b.amountPaid || 0), 0);
  const pendingCents  = active.reduce((s, b) => s + (b.remainingCents || 0), 0);

  const byStatus = {};
  for (const s of ADMIN_SETTABLE_STATUSES) byStatus[s] = bookings.filter(b => b.status === s).length;

  // Semaine courante (lundi → dimanche) vs semaine précédente
  const weekStart = ymdMonday(todayStr);
  const weekEnd   = ymdAddDays(weekStart, 6);
  const prevWeekStart = ymdAddDays(weekStart, -7);
  const prevWeekEnd   = ymdAddDays(weekStart, -1);

  const weekRevenueCents = active.filter(b => b.date >= weekStart && b.date <= weekEnd)
    .reduce((s, b) => s + (b.amountPaid || 0), 0);
  const prevWeekRevenueCents = active.filter(b => b.date >= prevWeekStart && b.date <= prevWeekEnd)
    .reduce((s, b) => s + (b.amountPaid || 0), 0);

  // Mois calendaire courant
  const monthPrefix = todayStr.slice(0, 7); // "YYYY-MM"
  const monthRevenueCents = active.filter(b => b.date.startsWith(monthPrefix))
    .reduce((s, b) => s + (b.amountPaid || 0), 0);
  const monthCount = bookings.filter(b => b.date.startsWith(monthPrefix)).length;

  // Suivi du chiffre d'affaires du mois (sur le montant des prestations)
  const [cy, cm] = todayStr.split('-').map(Number);
  const monthFrom = ymd(cy, cm, 1), monthTo = ymd(cy, cm, ymdLastDay(cy, cm));
  const monthRev  = revenueTotals(bookings, monthFrom, monthTo);
  const prevMonthY = cm === 1 ? cy - 1 : cy, prevMonthM = cm === 1 ? 12 : cm - 1;
  const prevMonthRev = revenueTotals(bookings, ymd(prevMonthY, prevMonthM, 1), ymd(prevMonthY, prevMonthM, ymdLastDay(prevMonthY, prevMonthM)));
  const avgBasketCents = monthRev.count ? Math.round(monthRev.totalCents / monthRev.count) : 0;
  const newClientsMonth = await prisma.client.count({ where: { createdAt: { gte: strToDate(monthFrom) } } });
  // Rendez-vous passés encore ouverts : à clôturer (statut « Livré ») pour entrer dans le chiffre réalisé
  const staleCount = bookings.filter(b => REVENUE_OPEN.includes(b.status) && b.date < todayStr).length;

  // Taux d'annulation / absence (sur l'ensemble des réservations)
  const cancelledCount = bookings.filter(b => b.status === 'cancelled' || b.status === 'no_show').length;
  const cancelRate = bookings.length ? Math.round((cancelledCount / bookings.length) * 100) : 0;

  // Prestation la plus demandée (sur les réservations actives)
  const serviceCounts = {};
  for (const b of active) serviceCounts[b.service] = (serviceCounts[b.service] || 0) + 1;
  let topService = null;
  for (const [id, count] of Object.entries(serviceCounts)) {
    if (!topService || count > topService.count) topService = { id, name: SERVICES[id]?.name || id, count };
  }

  res.json({
    today: todayList,
    tomorrow: tomorrowList,
    upcoming: upcomingList,
    todayYmd: todayStr,
    todayCount: todayList.length,
    tomorrowCount: tomorrowList.length,
    upcomingCount: upcomingList.length,
    totalCount: bookings.length,
    revenueCents,
    pendingCents,
    weekRevenueCents,
    prevWeekRevenueCents,
    monthRevenueCents,
    monthCount,
    monthLabel: `${MOIS_LONGS[cm - 1]} ${cy}`,
    monthCollectedCents: monthRev.collectedCents,
    monthForecastCents: monthRev.forecastCents,
    monthTotalCents: monthRev.totalCents,
    monthActiveCount: monthRev.count,
    prevMonthTotalCents: prevMonthRev.totalCents,
    avgBasketCents,
    newClientsMonth,
    staleCount,
    cancelRate,
    topService,
    byStatus
  });
});

// ── Pipeline des leads ───────────────────────────────────────
const ACTIVE_APPT = ['confirmed', 'dropped_off', 'in_progress', 'final_check', 'ready'];
const normKey = v => String(v || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function leadView(row) {
  const p = row.payload || {};
  return { id: row.id, createdAt: row.createdAt.toISOString(), ...p, notes: p.notes || [], history: p.history || [] };
}
async function loadLeads() {
  const rows = await prisma.eventLog.findMany({ where: { type: 'lead' }, orderBy: { createdAt: 'desc' }, take: 1500 });
  return rows.map(leadView);
}
// Un lead est « converti » dès qu'une réservation non annulée existe avec le même e-mail, créée après lui.
function markConverted(leads, bookings) {
  const byEmail = new Map();
  for (const b of bookings) {
    if (['cancelled', 'no_show'].includes(b.status) || !b.client.email || !b.createdAt) continue;
    const k = b.client.email.toLowerCase();
    if (!byEmail.has(k)) byEmail.set(k, []);
    byEmail.get(k).push(b);
  }
  for (const l of leads) {
    const list = l.email ? byEmail.get(l.email.toLowerCase()) : null;
    l.bookingCount = list ? list.length : 0;
    l.converted = !!list && list.some(b => b.createdAt >= l.createdAt);
  }
}

app.get('/api/admin/pipeline', async (req, res) => {
  const [leads, bookings] = await Promise.all([loadLeads(), readBookings()]);
  markConverted(leads, bookings);
  const now = Date.now(), day = 86400000;
  const open = leads.filter(l => !l.archived && !l.converted);
  const confirmed = bookings.filter(b => ACTIVE_APPT.includes(b.status))
    .sort((a, b) => (a.date + a.time) < (b.date + b.time) ? -1 : 1);

  const recent30 = leads.filter(l => now - Date.parse(l.createdAt) <= 30 * day);
  const converted30 = recent30.filter(l => l.converted).length;
  const delays = [];
  for (const l of recent30) {
    const first = (l.history || []).find(h => h.to && h.to !== 'new' && Date.parse(h.at) >= Date.parse(l.createdAt));
    if (first) delays.push(Date.parse(first.at) - Date.parse(l.createdAt));
  }
  res.json({
    leads: open.slice(0, 300),
    archivedCount: leads.filter(l => l.archived && !l.converted).length,
    appointments: confirmed.slice(0, 200),
    stats: {
      newCount: open.filter(l => l.status === 'new').length,
      toCallCount: open.filter(l => l.status === 'to_call').length,
      contactedCount: open.filter(l => l.status === 'contacted').length,
      confirmedCount: confirmed.length,
      received7d: leads.filter(l => now - Date.parse(l.createdAt) <= 7 * day).length,
      received30d: recent30.length,
      converted30d: converted30,
      conversionRate30d: recent30.length ? Math.round((converted30 / recent30.length) * 100) : null,
      avgFirstContactHours: delays.length ? Math.round((delays.reduce((a, b) => a + b, 0) / delays.length) / 360000) / 10 : null
    }
  });
});

app.get('/api/admin/leads/archived', async (req, res) => {
  const leads = (await loadLeads()).filter(l => l.archived);
  res.json({ leads: leads.slice(0, 200) });
});

// Création manuelle (appel, message Instagram/WhatsApp…) : même fiche, origine « manuel ».
app.post('/api/admin/leads', async (req, res) => {
  const b = req.body || {};
  const firstName = clipText(b.firstName, 80);
  if (!firstName) return res.status(400).json({ error: 'Le prénom est obligatoire.' });
  const email = clipText(b.email, 160).toLowerCase();
  if (email && !isValidEmail(email)) return res.status(400).json({ error: 'Adresse email invalide.' });
  const now = new Date().toISOString();
  const channel = clipText(b.channel, 60) || 'Saisie manuelle';
  const row = await prisma.eventLog.create({
    data: {
      type: 'lead',
      payload: {
        kind: 'manuel', origin: 'manuel', firstName, lastName: clipText(b.lastName, 80), email, phone: clipText(b.phone, 40),
        vehicle: clipText(b.vehicle, 160), subject: clipText(b.subject, 200), message: clipText(b.message, 4000),
        source: channel, attribution: parseSource(''), channel, photos: 0,
        status: LEAD_STATUSES.includes(b.status) ? b.status : 'new', archived: false, notes: [], history: [{ at: now, to: 'new' }]
      }
    }
  });
  res.json({ ok: true, lead: leadView(row) });
});

app.patch('/api/admin/leads/:id', async (req, res) => {
  const row = await prisma.eventLog.findFirst({ where: { id: req.params.id, type: 'lead' } });
  if (!row) return res.status(404).json({ error: 'Lead introuvable' });
  const p = { ...(row.payload || {}) };
  p.notes = [...(p.notes || [])]; p.history = [...(p.history || [])];
  const { status, note, archived } = req.body || {};
  const now = new Date().toISOString();
  if (status !== undefined) {
    if (!LEAD_STATUSES.includes(status)) return res.status(400).json({ error: 'Statut invalide' });
    if (p.status !== status) { p.history.push({ at: now, from: p.status, to: status }); p.status = status; }
  }
  if (typeof note === 'string' && note.trim()) p.notes.push({ at: now, text: clipText(note, 1000) });
  if (archived !== undefined && !!archived !== !!p.archived) {
    p.archived = !!archived;
    p.history.push({ at: now, to: p.archived ? 'archived' : 'restored' });
  }
  for (const k of ['firstName', 'lastName', 'phone', 'vehicle']) if (typeof req.body?.[k] === 'string') p[k] = clipText(req.body[k], k === 'vehicle' ? 160 : 80);
  if (typeof req.body?.email === 'string') {
    const e = clipText(req.body.email, 160).toLowerCase();
    if (e && !isValidEmail(e)) return res.status(400).json({ error: 'Adresse email invalide.' });
    p.email = e;
  }
  const saved = await prisma.eventLog.update({ where: { id: row.id }, data: { payload: p } });
  res.json({ ok: true, lead: leadView(saved) });
});

// ── Campagnes ────────────────────────────────────────────────
// Registre tenu à la main (le site ne voit ni les dépenses ni les clics : voir les gestionnaires
// de publicités) + attribution des leads et réservations d'après les paramètres utm_ du lien.
const CAMPAIGN_STATUSES = ['draft', 'pending', 'active', 'paused', 'ended'];
function campaignView(row) { return { id: row.id, createdAt: row.createdAt.toISOString(), ...(row.payload || {}) }; }
function campaignFields(b, base = {}) {
  const out = { ...base };
  if (typeof b.name === 'string') out.name = clipText(b.name, 120);
  if (typeof b.platform === 'string') out.platform = clipText(b.platform, 60);
  if (typeof b.objective === 'string') out.objective = clipText(b.objective, 120);
  if (typeof b.notes === 'string') out.notes = clipText(b.notes, 600);
  if (typeof b.url === 'string') out.url = clipText(b.url, 300);
  if (typeof b.startDate === 'string') out.startDate = /^\d{4}-\d{2}-\d{2}$/.test(b.startDate) ? b.startDate : '';
  if (b.status !== undefined && CAMPAIGN_STATUSES.includes(b.status)) out.status = b.status;
  if (b.dailyBudget !== undefined) { const n = Number(b.dailyBudget); out.dailyBudget = Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null; }
  return out;
}
// Deux campagnes connues au premier affichage (modifiables, sans montant inventé).
async function ensureCampaignSeed() {
  const n = await prisma.eventLog.count({ where: { type: 'campaign' } });
  if (n > 0) return;
  await prisma.eventLog.createMany({ data: [
    { type: 'campaign', payload: { name: 'REYCE – Car Spa – Prospects', platform: 'Meta (Instagram / Facebook)', objective: 'Prospects · évènement Lead', status: 'draft',
      notes: 'Reels · Lyon + 50 km · 25 ans et plus · destination : page de réservation.', url: 'https://www.reyce.fr/rendez-vous', dailyBudget: null, startDate: '' } },
    { type: 'campaign', payload: { name: 'Google Ads – PPF', platform: 'Google Ads', objective: 'Demandes de devis PPF', status: 'pending',
      notes: 'À lancer après la validation de l\'annonceur par Google.', url: 'https://www.reyce.fr/ppf', dailyBudget: null, startDate: '' } }
  ] });
}

app.get('/api/admin/campaigns', async (req, res) => {
  await ensureCampaignSeed();
  const [rows, leads, bookings] = await Promise.all([
    prisma.eventLog.findMany({ where: { type: 'campaign' }, orderBy: { createdAt: 'asc' } }),
    loadLeads(), readBookings()
  ]);
  markConverted(leads, bookings);
  const since = Date.now() - 30 * 86400000;
  // attribution : un enregistrement par lead et par réservation, rangé selon sa campagne utm (sinon sa source)
  const groups = new Map();
  const touch = (channel, campaign) => {
    const key = channel + '||' + campaign;
    if (!groups.has(key)) groups.set(key, { channel, campaign, leads: 0, bookings: 0, revenueCents: 0, lastAt: null });
    return groups.get(key);
  };
  const stamp = (g, iso) => { if (iso && (!g.lastAt || iso > g.lastAt)) g.lastAt = iso; };
  for (const l of leads) {
    if (Date.parse(l.createdAt) < since) continue;
    const a = l.attribution || {};
    const g = touch(l.channel || channelLabel(a), a.utm_campaign || '');
    g.leads++; stamp(g, l.createdAt);
  }
  for (const b of bookings) {
    if (['cancelled', 'no_show'].includes(b.status) || !b.createdAt || Date.parse(b.createdAt) < since) continue;
    const a = parseSource((b.client.notes || '').replace(/^.*?Source : /, ''));
    const g = touch(channelLabel(a), a.utm_campaign || '');
    g.bookings++; g.revenueCents += b.totalCents || 0; stamp(g, b.createdAt);
  }
  const attribution = [...groups.values()].sort((x, y) => (y.leads + y.bookings) - (x.leads + x.bookings));
  const campaigns = rows.map(r => {
    const c = campaignView(r), k = normKey(c.name);
    const mine = attribution.filter(g => g.campaign && normKey(g.campaign) === k);
    return { ...c, stats: { leads: mine.reduce((n, g) => n + g.leads, 0), bookings: mine.reduce((n, g) => n + g.bookings, 0), revenueCents: mine.reduce((n, g) => n + g.revenueCents, 0) } };
  });
  res.json({ campaigns, attribution });
});
app.post('/api/admin/campaigns', async (req, res) => {
  const data = campaignFields(req.body || {}, { status: 'draft' });
  if (!data.name) return res.status(400).json({ error: 'Le nom de la campagne est obligatoire.' });
  const row = await prisma.eventLog.create({ data: { type: 'campaign', payload: data } });
  res.json({ ok: true, campaign: campaignView(row) });
});
app.patch('/api/admin/campaigns/:id', async (req, res) => {
  const row = await prisma.eventLog.findFirst({ where: { id: req.params.id, type: 'campaign' } });
  if (!row) return res.status(404).json({ error: 'Campagne introuvable' });
  const data = campaignFields(req.body || {}, row.payload || {});
  if (!data.name) return res.status(400).json({ error: 'Le nom de la campagne est obligatoire.' });
  const saved = await prisma.eventLog.update({ where: { id: row.id }, data: { payload: data } });
  res.json({ ok: true, campaign: campaignView(saved) });
});
app.delete('/api/admin/campaigns/:id', async (req, res) => {
  await prisma.eventLog.deleteMany({ where: { id: req.params.id, type: 'campaign' } });
  res.json({ ok: true });
});

// ── Remise à zéro des données de test ───────────────────────
// Outil volontairement protégé : connexion admin + phrase de confirmation saisie à la main. Ne touche ni
// au catalogue de prestations, ni aux disponibilités, ni aux campagnes.
const RESET_PHRASE = 'REMETTRE A ZERO';
app.get('/api/admin/reset-preview', async (req, res) => {
  const [appts, leadCount, clientCount] = await Promise.all([
    prisma.appointment.findMany({ where: { status: { not: 'pending_payment' } }, orderBy: [{ date: 'asc' }, { startTime: 'asc' }] }),
    prisma.eventLog.count({ where: { type: 'lead' } }),
    prisma.client.count()
  ]);
  const pending = await prisma.appointment.count({ where: { status: 'pending_payment' } });
  res.json({
    appointments: appts.length,
    pendingPayment: pending,
    withPayment: appts.filter(a => a.amountPaidCents > 0).length,
    calendarEvents: (await prisma.appointment.count({ where: { googleEventId: { not: null } } })),
    leads: leadCount,
    clients: clientCount,
    sample: appts.slice(0, 8).map(a => ({ date: dateToStr(a.date), time: a.startTime, name: `${a.guestFirstName} ${a.guestLastName}`.trim(), status: a.status }))
  });
});

app.post('/api/admin/reset-data', async (req, res) => {
  const b = req.body || {};
  if (b.confirm !== RESET_PHRASE) return res.status(400).json({ error: `Pour confirmer, saisissez exactement : ${RESET_PHRASE}` });
  const out = { appointments: 0, calendarEvents: 0, calendarFailed: 0, logs: 0, clients: 0, leads: 0 };
  try {
    if (b.appointments) {
      const appts = await prisma.appointment.findMany({ select: { id: true, googleEventId: true } });
      if (b.calendar) {
        for (const a of appts) {
          if (!a.googleEventId) continue;
          if (await deleteCalendarEvent(a.googleEventId)) out.calendarEvents++; else out.calendarFailed++;
        }
      }
      const ids = appts.map(a => a.id);
      await prisma.$transaction(async tx => {
        out.logs = (await tx.eventLog.deleteMany({ where: { appointmentId: { in: ids } } })).count;
        out.appointments = (await tx.appointment.deleteMany({})).count; // les comptes rendus Care Report sont supprimés en cascade
        if (b.clients) out.clients = (await tx.client.deleteMany({})).count; // les véhicules des clients suivent en cascade
      });
    } else if (b.clients) {
      return res.status(400).json({ error: 'Les clients ne peuvent être supprimés qu\'avec les rendez-vous.' });
    }
    if (b.leads) out.leads = (await prisma.eventLog.deleteMany({ where: { type: 'lead' } })).count;
    console.log('[Admin] Remise à zéro des données :', JSON.stringify(out));
    res.json({ ok: true, ...out });
  } catch (err) {
    console.error('[Admin] Remise à zéro impossible :', safeMsg(err));
    res.status(500).json({ error: 'La suppression a échoué : ' + String(err.message).split('\n').pop().slice(0, 160) });
  }
});

// Liste des clients agrégée à partir des réservations (pas de compte
// client — regroupement par email, avec notes internes éditables)
app.get('/api/admin/clients', async (req, res) => {
  const bookings = await readBookings();
  const byEmail = new Map();

  for (const b of bookings.sort((a, z) => (a.date + a.time) < (z.date + z.time) ? -1 : 1)) {
    const email = b.client.email;
    if (!email) continue;
    if (!byEmail.has(email)) {
      byEmail.set(email, {
        email,
        firstName: b.client.firstName,
        lastName:  b.client.lastName,
        phone:     b.client.phone,
        vehicles:  new Set(),
        appointmentCount: 0,
        totalSpentCents: 0,
        lastDate: null,
        notes: null
      });
    }
    const c = byEmail.get(email);
    c.firstName = b.client.firstName;
    c.lastName  = b.client.lastName;
    c.phone     = b.client.phone;
    if (b.vehicleModel) c.vehicles.add(b.vehicleModel);
    c.appointmentCount += 1;
    // Montant réalisé = prestations livrées (les règlements se font à l'atelier, amountPaid reste à 0)
    if (b.status === 'completed') c.totalSpentCents += (b.totalCents || 0);
    c.lastDate = b.date;
  }

  const notesRows = await prisma.client.findMany({ where: { email: { in: [...byEmail.keys()] } } });
  for (const row of notesRows) {
    const c = byEmail.get(row.email);
    if (c) c.notes = row.notes;
  }

  const clients = [...byEmail.values()].map(c => ({ ...c, vehicles: [...c.vehicles] }));
  res.json({ clients });
});

// Envoi d'un email marketing (promo, actualité...) à une liste de clients.
// Envoi séquentiel avec un léger délai entre chaque envoi (limite d'API Gmail).
app.post('/api/admin/marketing/send', async (req, res) => {
  const { subject, message, emails } = req.body;
  if (!subject?.trim() || !message?.trim())
    return res.status(400).json({ error: 'Objet et message requis' });

  const list = Array.isArray(emails) ? [...new Set(emails.filter(Boolean))] : [];
  if (!list.length) return res.status(400).json({ error: 'Aucun destinataire sélectionné' });
  if (list.length > 300) return res.status(400).json({ error: 'Trop de destinataires (limite 300 par envoi)' });

  const clientsRows = await prisma.client.findMany({ where: { email: { in: list } } });
  const nameByEmail = Object.fromEntries(clientsRows.map(c => [c.email, c.firstName]));

  let sent = 0, failed = 0;
  for (const email of list) {
    try {
      const built = buildMarketingEmail(nameByEmail[email] || '', subject, message);
      await sendEmail(email, built.subject, built.html);
      sent++;
    } catch (err) {
      failed++;
      console.error(`[Marketing] ✗ ${maskEmail(email)} :`, safeMsg(err));
    }
    await new Promise(r => setTimeout(r, 300));
  }

  console.log(`[Marketing] Campagne "${subject}" — ${sent} envoyé(s), ${failed} échec(s)`);
  res.json({ ok: true, sent, failed, total: list.length });
});

// Crée la fiche client (table Client) si elle n'existe pas encore, à
// partir de la dernière réservation connue pour cet email.
async function ensureClient(email) {
  const existing = await prisma.client.findUnique({ where: { email } });
  if (existing) return existing;

  const latest = await prisma.appointment.findFirst({
    where: { guestEmail: email },
    orderBy: { createdAt: 'desc' }
  });
  if (!latest) return null;

  return prisma.client.create({
    data: { email, firstName: latest.guestFirstName, lastName: latest.guestLastName, phone: latest.guestPhone }
  });
}

// Garde une fiche client à jour dès qu'un rendez-vous est confirmé — la
// base de données clients ne dépend plus d'une action manuelle de l'admin
// (notes/véhicule) pour exister.
async function upsertClientFromGuest(client) {
  if (!client?.email) return;
  try {
    await prisma.client.upsert({
      where:  { email: client.email },
      update: { firstName: client.firstName, lastName: client.lastName, phone: client.phone },
      create: { email: client.email, firstName: client.firstName, lastName: client.lastName, phone: client.phone }
    });
  } catch (err) {
    console.error('[Client] Erreur upsert :', safeMsg(err));
  }
}

// Enregistrer une note interne sur un client (crée la fiche client si besoin)
app.patch('/api/admin/clients/:email', async (req, res) => {
  const email = decodeURIComponent(req.params.email);
  const { notes } = req.body;

  const client = await ensureClient(email);
  if (!client) return res.status(404).json({ error: 'Client introuvable' });

  await prisma.client.update({ where: { email }, data: { notes } });
  res.json({ ok: true });
});

// Détail d'un client : coordonnées, véhicules enregistrés, historique complet
app.get('/api/admin/clients/:email', async (req, res) => {
  const email = decodeURIComponent(req.params.email);

  const client = await ensureClient(email);
  if (!client) return res.status(404).json({ error: 'Client introuvable' });

  const [vehicles, appointments] = await Promise.all([
    prisma.vehicle.findMany({ where: { clientId: client.id }, orderBy: { createdAt: 'desc' } }),
    prisma.appointment.findMany({
      where: { guestEmail: email, status: { not: 'pending_payment' } },
      orderBy: [{ date: 'desc' }, { startTime: 'desc' }]
    })
  ]);

  res.json({
    client: { email: client.email, firstName: client.firstName, lastName: client.lastName, phone: client.phone, notes: client.notes },
    vehicles,
    appointments: appointments.map(toBooking)
  });
});

// Ajouter un véhicule à la fiche client
app.post('/api/admin/clients/:email/vehicles', async (req, res) => {
  const email = decodeURIComponent(req.params.email);
  const { make, model, plate, category, notes } = req.body;

  const client = await ensureClient(email);
  if (!client) return res.status(404).json({ error: 'Client introuvable' });
  if (!make && !model && !plate) return res.status(400).json({ error: 'Renseignez au moins la marque, le modèle ou l\'immatriculation' });

  const vehicle = await prisma.vehicle.create({
    data: { clientId: client.id, make: make || null, model: model || null, plate: plate || null, category: category || null, notes: notes || null }
  });
  res.json({ ok: true, vehicle });
});

// Retirer un véhicule d'une fiche client
app.delete('/api/admin/vehicles/:vehicleId', async (req, res) => {
  try {
    await prisma.vehicle.delete({ where: { id: req.params.vehicleId } });
    res.json({ ok: true });
  } catch {
    res.status(404).json({ error: 'Véhicule introuvable' });
  }
});

// Annuler / modifier le statut d'une réservation
app.patch('/api/admin/booking/:sessionId', async (req, res) => {
  const { sessionId }        = req.params;
  const { status, internalNotes } = req.body;

  if (status && !ADMIN_SETTABLE_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Statut invalide' });
  }

  try {
    const data = {};
    if (status !== undefined) data.status = status;
    if (internalNotes !== undefined) data.internalNotes = internalNotes;
    if (!Object.keys(data).length) data.status = 'cancelled';
    await prisma.appointment.update({ where: { stripeSessionId: sessionId }, data });
    res.json({ ok: true });
  } catch {
    res.status(404).json({ error: 'Réservation introuvable' });
  }
});

// ============================================================
// REYCE Care Report — prototype : un rapport par rendez-vous, consultable
// via un lien privé (token non devinable), sans compte client.
// ============================================================

// Récupérer (ou état vide) le Care Report d'un rendez-vous
app.get('/api/admin/care-report/:sessionId', async (req, res) => {
  const appt = await prisma.appointment.findUnique({
    where: { stripeSessionId: req.params.sessionId },
    include: { careReport: true }
  });
  if (!appt) return res.status(404).json({ error: 'Réservation introuvable' });

  res.json(appt.careReport || {
    photosBefore: [], photosAfter: [], intervention: '', protections: '',
    observations: '', careAdvice: '', nextService: '', published: false, token: null
  });
});

// Créer / mettre à jour le Care Report d'un rendez-vous
app.put('/api/admin/care-report/:sessionId', async (req, res) => {
  const appt = await prisma.appointment.findUnique({ where: { stripeSessionId: req.params.sessionId } });
  if (!appt) return res.status(404).json({ error: 'Réservation introuvable' });

  const { photosBefore, photosAfter, intervention, protections, observations, careAdvice, nextService, published } = req.body;
  const MAX_PHOTOS = 8;
  const clampPhotos = (arr) => (Array.isArray(arr) ? arr.filter(x => typeof x === 'string' && /^data:image\/(jpeg|png|webp|heic);base64,[A-Za-z0-9+/=]+$/.test(x)).slice(0, MAX_PHOTOS) : []);

  const data = {
    photosBefore: clampPhotos(photosBefore),
    photosAfter:  clampPhotos(photosAfter),
    intervention: intervention || null,
    protections:  protections || null,
    observations: observations || null,
    careAdvice:   careAdvice || null,
    nextService:  nextService || null,
    published:    !!published
  };

  const report = await prisma.careReport.upsert({
    where:  { appointmentId: appt.id },
    update: data,
    create: { appointmentId: appt.id, ...data }
  });
  res.json({ ok: true, token: report.token, published: report.published });
});

// Envoyer le lien du Care Report par email au client (uniquement si publié)
app.post('/api/admin/care-report/:sessionId/send', async (req, res) => {
  const appt = await prisma.appointment.findUnique({
    where: { stripeSessionId: req.params.sessionId },
    include: { careReport: true }
  });
  if (!appt) return res.status(404).json({ error: 'Réservation introuvable' });
  if (!appt.careReport || !appt.careReport.published) {
    return res.status(400).json({ error: 'Publiez le Care Report avant de l\'envoyer' });
  }

  const link = `${process.env.BASE_URL}/care-report.html?token=${appt.careReport.token}`;
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#070707; font-family:'Helvetica Neue',Helvetica,Arial,sans-serif; color:#e0e0e0; }
  .wrap { max-width:520px; margin:0 auto; padding:56px 32px; }
  .logo { font-size:18px; font-weight:600; letter-spacing:.38em; text-transform:uppercase; color:#fff; margin-bottom:48px; }
  .title { font-size:26px; font-weight:300; color:#fff; line-height:1.25; margin-bottom:20px; font-style:italic; }
  .body { font-size:14px; color:#aaa; line-height:1.8; margin-bottom:32px; }
  .cta { display:inline-block; padding:14px 30px; background:#fff; color:#080808; font-size:11px; font-weight:600; letter-spacing:.18em; text-transform:uppercase; text-decoration:none; }
  .footer { border-top:1px solid #141414; padding-top:24px; margin-top:48px; }
  .footer p { font-size:11px; color:#444; line-height:1.8; }
</style></head><body>
<div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <p class="title">Votre véhicule,<br>suivi de près.</p>
  <p class="body">Bonjour ${appt.guestFirstName},<br><br>Retrouvez le compte-rendu personnalisé de l'intervention réalisée sur votre véhicule : photos, soins appliqués et conseils d'entretien.</p>
  <a href="${link}" class="cta">Consulter mon Care Report</a>
  <div class="footer"><p>REYCE · Atelier automobile premium · Lyon</p></div>
</div>
</body></html>`;

  try {
    await sendEmail(appt.guestEmail, 'Votre REYCE Care Report', html);
    await prisma.careReport.update({ where: { id: appt.careReport.id }, data: { sentAt: new Date() } });
    res.json({ ok: true });
  } catch (err) {
    console.error('[CareReport] ✗ Envoi :', safeMsg(err));
    res.status(500).json({ error: err.message });
  }
});

// Lecture publique d'un Care Report (aucune authentification — sécurité par
// token non devinable, comme convenu pour ce prototype sans compte client)
app.get('/api/care/:token', async (req, res) => {
  const report = await prisma.careReport.findUnique({
    where: { token: req.params.token },
    include: { appointment: true }
  });
  if (!report || !report.published) return res.status(404).json({ error: 'Rapport introuvable' });

  const appt = report.appointment;
  res.json({
    serviceName: SERVICES[appt.serviceId]?.name || appt.serviceId,
    date: dateToStr(appt.date),
    vehicleLabel: [appt.vehicleCategory, appt.vehicleLabel].filter(Boolean).join(' — ') || null,
    clientFirstName: appt.guestFirstName,
    photosBefore: report.photosBefore,
    photosAfter: report.photosAfter,
    intervention: report.intervention,
    protections: report.protections,
    observations: report.observations,
    careAdvice: report.careAdvice,
    nextService: report.nextService
  });
});

// Lire les blocages
app.get('/api/admin/blocked', async (req, res) => {
  res.json(await readBlocked());
});

// Bloquer une date entière
app.post('/api/admin/block-date', async (req, res) => {
  const { date } = req.body;
  if (!date) return res.status(400).json({ error: 'Date requise' });
  await blockDate(date);
  res.json({ ok: true });
});

// Débloquer une date
app.delete('/api/admin/block-date', async (req, res) => {
  const { date } = req.body;
  if (!date) return res.status(400).json({ error: 'Date requise' });
  await unblockDate(date);
  res.json({ ok: true });
});

// Bloquer un créneau spécifique
app.post('/api/admin/block-slot', async (req, res) => {
  const { date, time } = req.body;
  if (!date || !time) return res.status(400).json({ error: 'Date et créneau requis' });
  await blockSlot(date, time);
  res.json({ ok: true });
});

// Débloquer un créneau
app.delete('/api/admin/block-slot', async (req, res) => {
  const { date, time } = req.body;
  if (!date || !time) return res.status(400).json({ error: 'Date et créneau requis' });
  await unblockSlot(date, time);
  res.json({ ok: true });
});

// Email + SMS de rappel de rendez-vous (envoi manuel, typiquement la veille)
app.post('/api/admin/send-reminder', async (req, res) => {
  const { sessionId } = req.body;
  const booking = await findBookingBySessionId(sessionId);
  if (!booking) return res.status(404).json({ error: 'Réservation introuvable' });

  const firstName = booking.client?.firstName || 'Client';
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  body{background:#070707;margin:0;padding:48px 20px;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;}
  .wrap{max-width:520px;margin:0 auto;padding:0;}
  .logo{font-size:16px;font-weight:600;letter-spacing:.38em;text-transform:uppercase;color:#fff;margin-bottom:48px;}
  .title{font-size:28px;font-weight:300;color:#fff;line-height:1.2;font-style:italic;margin-bottom:16px;}
  .body{font-size:14px;color:#888;line-height:1.8;margin-bottom:32px;}
  .box{background:#0f0f0f;border:1px solid #1c1c1c;padding:20px 24px;margin-bottom:32px;}
  .box .lbl{font-size:10px;letter-spacing:.18em;text-transform:uppercase;color:#555;margin-bottom:4px;}
  .box .val{font-size:15px;color:#e0e0e0;margin-bottom:14px;}
  .divider{border:none;border-top:1px solid #1a1a1a;margin:32px 0;}
  .addr{font-size:12px;color:#555;line-height:1.9;}
  .foot{font-size:11px;color:#333;margin-top:40px;}
</style></head><body>
<div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <p class="title">À demain,<br>${firstName}.</p>
  <p class="body">Petit rappel : votre rendez-vous approche. Nous avons hâte de prendre soin de votre véhicule.</p>
  <div class="box">
    <div class="lbl">Prestation</div><div class="val">${booking.serviceName || booking.service}</div>
    <div class="lbl">Date</div><div class="val">${formatDate(booking.date)}</div>
    <div class="lbl">Heure</div><div class="val">${booking.time}</div>
  </div>
  <hr class="divider">
  <p class="addr">47 chemin du Pras · La Mulatière, Lyon<br>07 63 00 43 85</p>
  <p class="foot">REYCE · Atelier automobile premium · Lyon</p>
</div></body></html>`;

  try {
    await sendEmail(booking.client.email, `Rappel — Votre rendez-vous REYCE du ${formatDate(booking.date)}`, html);
    if (booking.client?.phone) {
      await sendSMS(booking.client.phone, `REYCE — Rappel : rendez-vous ${formatDate(booking.date)} à ${booking.time}. 47 chemin du Pras, La Mulatière. À demain !`).catch(() => {});
    }
    console.log(`[Admin] ✓ Email "rappel" → ${maskEmail(booking.client.email)}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Admin] ✗ send-reminder :', safeMsg(err));
    res.status(500).json({ error: err.message });
  }
});

// Email véhicule prêt
app.post('/api/admin/send-ready', async (req, res) => {
  const { sessionId } = req.body;
  const booking = await findBookingBySessionId(sessionId);
  if (!booking) return res.status(404).json({ error: 'Réservation introuvable' });

  const firstName = booking.client?.firstName || 'Client';
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  body{background:#070707;margin:0;padding:48px 20px;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;}
  .wrap{max-width:520px;margin:0 auto;padding:0;}
  .logo{font-size:16px;font-weight:600;letter-spacing:.38em;text-transform:uppercase;color:#fff;margin-bottom:48px;}
  .title{font-size:28px;font-weight:300;color:#fff;line-height:1.2;font-style:italic;margin-bottom:16px;}
  .body{font-size:14px;color:#888;line-height:1.8;margin-bottom:40px;}
  .divider{border:none;border-top:1px solid #1a1a1a;margin:32px 0;}
  .addr{font-size:12px;color:#555;line-height:1.9;}
  .foot{font-size:11px;color:#333;margin-top:40px;}
</style></head><body>
<div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <p class="title">Votre véhicule<br>est prêt.</p>
  <p class="body">Bonjour ${firstName},<br><br>Chaque détail a été traité avec précision. Votre véhicule vous attend à l'atelier.</p>
  <hr class="divider">
  <p class="addr">47 chemin du Pras · La Mulatière, Lyon<br>07 63 00 43 85</p>
  <p class="foot">REYCE · Atelier automobile premium · Lyon</p>
</div></body></html>`;

  try {
    await sendEmail(booking.client.email, 'Votre véhicule est prêt — REYCE', html);
    if (booking.client?.phone) {
      await sendSMS(booking.client.phone, `REYCE — Votre véhicule est prêt. Chaque détail a été traité avec précision. À tout de suite ! 47 chemin du Pras, La Mulatière.`).catch(() => {});
    }
    console.log(`[Admin] ✓ Email "prêt" → ${maskEmail(booking.client.email)}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Admin] ✗ send-ready :', safeMsg(err));
    res.status(500).json({ error: err.message });
  }
});

// Email demande d'avis
app.post('/api/admin/send-review', async (req, res) => {
  const { sessionId } = req.body;
  const booking = await findBookingBySessionId(sessionId);
  if (!booking) return res.status(404).json({ error: 'Réservation introuvable' });

  const firstName = booking.client?.firstName || 'Client';
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  body{background:#070707;margin:0;padding:48px 20px;font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;}
  .wrap{max-width:520px;margin:0 auto;}
  .logo{font-size:16px;font-weight:600;letter-spacing:.38em;text-transform:uppercase;color:#fff;margin-bottom:48px;}
  .title{font-size:28px;font-weight:300;color:#fff;line-height:1.2;font-style:italic;margin-bottom:16px;}
  .body{font-size:14px;color:#888;line-height:1.8;margin-bottom:32px;}
  .cta{display:inline-block;padding:13px 28px;background:#fff;color:#080808;font-size:11px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;text-decoration:none;margin-bottom:40px;}
  .divider{border:none;border-top:1px solid #1a1a1a;margin:32px 0;}
  .foot{font-size:11px;color:#333;margin-top:32px;}
</style></head><body>
<div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <p class="title">Merci pour<br>votre confiance.</p>
  <p class="body">Bonjour ${firstName},<br><br>Nous espérons que votre expérience REYCE a été à la hauteur de vos attentes. Votre avis compte énormément pour nous et aide d'autres passionnés à nous découvrir.</p>
  <a href="https://www.google.com/search?q=REYCE+Lyon+avis" class="cta">Laisser un avis Google</a>
  <hr class="divider">
  <p class="foot">REYCE · Atelier automobile premium · Lyon</p>
</div></body></html>`;

  try {
    await sendEmail(booking.client.email, 'Merci pour votre confiance — REYCE', html);
    console.log(`[Admin] ✓ Email "avis" → ${maskEmail(booking.client.email)}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('[Admin] ✗ send-review :', safeMsg(err));
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// Rappel automatique de la veille + confirmation de venue
// Chaque jour vers 17 h (heure de Paris), les clients dont le rendez-vous est demain reçoivent un
// e-mail avec le lien Google Agenda et un bouton « Je confirme ma venue ». La confirmation est
// inscrite dans les notes internes du rendez-vous (visible dans l'administration). Un rappel n'est
// jamais envoyé deux fois (journal EventLog) ; REMINDERS_DISABLED=1 désactive l'envoi.
// ============================================================
function parisYmd(date) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23', hour: '2-digit' })
    .formatToParts(date).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: +p.hour };
}
function addDaysYmd(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}
function buildReminderEmail(booking, svc, token) {
  const first = escapeHtml(booking.client?.firstName || '');
  const data = { date: booking.date, time: booking.time, vehicleType: booking.vehicleType, vehicleModel: booking.vehicleModel };
  const vehicle = escapeHtml([booking.vehicleType, booking.vehicleModel].filter(Boolean).join(' — ') || '—');
  const confirmUrl = `${process.env.BASE_URL}/rdv-confirmation.html?t=${encodeURIComponent(token)}`;
  const html = `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body { background:#070707; font-family:'Helvetica Neue',Helvetica,Arial,sans-serif; color:#e0e0e0; -webkit-font-smoothing:antialiased; }
  .wrap { max-width:560px; margin:0 auto; padding:56px 32px; }
  .logo { font-size:18px; font-weight:600; letter-spacing:0.38em; text-transform:uppercase; color:#fff; margin-bottom:56px; }
  .title { font-size:30px; font-weight:300; color:#fff; line-height:1.2; margin-bottom:10px; font-style:italic; }
  .sub { font-size:14px; color:#777; margin-bottom:40px; line-height:1.75; }
  .table { width:100%; border-collapse:collapse; margin-bottom:28px; }
  .table td { padding:14px 0; border-bottom:1px solid #181818; font-size:14px; vertical-align:top; line-height:1.5; }
  .table td.lbl { color:#555; font-size:10px; letter-spacing:0.18em; text-transform:uppercase; width:40%; padding-top:16px; }
  .box { background:#0f0f0f; border:1px solid #1c1c1c; padding:20px 24px; margin-bottom:28px; }
  .box p { font-size:13px; color:#666; line-height:1.8; }
  .btn { display:block; text-align:center; padding:15px 24px; background:#fff; color:#080808 !important; font-size:11px; font-weight:600; letter-spacing:0.18em; text-transform:uppercase; text-decoration:none; margin-bottom:16px; }
  .divider { border:none; border-top:1px solid #181818; margin:32px 0; }
  .addr-title { font-size:10px; letter-spacing:0.22em; text-transform:uppercase; color:#555; margin-bottom:12px; }
  .addr-val { font-size:13px; color:#888; line-height:1.9; }
  .footer { border-top:1px solid #141414; padding-top:24px; margin-top:40px; }
  .footer p { font-size:11px; color:#444; line-height:1.8; }
</style></head>
<body><div class="wrap">
  <div class="logo"><img src="${process.env.BASE_URL}/assets/images/logo.png" width="30" height="36" alt="REYCE" style="display:block;margin:0 0 12px;border:0;"><span>REYCE</span></div>
  <p class="title">Rendez-vous<br>demain.</p>
  <p class="sub">Bonjour ${first},<br>nous vous attendons demain à <b style="color:#fff">${escapeHtml(booking.time)}</b> à l'atelier.</p>
  <table class="table">
    <tr><td class="lbl">Prestation</td><td>${escapeHtml(svc ? svc.name : booking.serviceName)}</td></tr>
    <tr><td class="lbl">Date</td><td>${formatDate(booking.date)}</td></tr>
    <tr><td class="lbl">Heure</td><td>${escapeHtml(booking.time)}</td></tr>
    <tr><td class="lbl">Véhicule</td><td>${vehicle}</td></tr>
  </table>
  <a class="btn" href="${confirmUrl}">Je confirme ma venue</a>
  ${calendarButtonHtml(data, svc)}
  <div class="box"><p><strong style="color:#999">Un empêchement ?</strong> Répondez simplement à cet e-mail ou appelez-nous au 07 63 00 43 85 : nous décalons votre rendez-vous.</p></div>
  <hr class="divider">
  <p class="addr-title">Où nous trouver</p>
  <p class="addr-val">47 chemin du Pras · La Mulatière, Lyon<br>07 63 00 43 85<br>reyceatelier@gmail.com</p>
  <div class="footer"><p>REYCE · Atelier automobile premium · Lyon<br>www.reyce.fr · @reyce.lyon</p></div>
</div></body></html>`;
  return { subject: `REYCE — rendez-vous demain à ${booking.time}`, html };
}

let remindersRunning = false;
async function runReminders(opts) {
  opts = opts || {};
  if (process.env.REMINDERS_DISABLED === '1') return { skipped: 'désactivé' };
  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_REFRESH_TOKEN) return { skipped: 'e-mail non configuré' };
  if (remindersRunning) return { skipped: 'déjà en cours' };
  const now = opts.now || new Date();
  const { ymd, hour } = parisYmd(now);
  if (!opts.force && (hour < 17 || hour >= 21)) return { skipped: 'hors fenêtre (17 h – 21 h, heure de Paris)' };
  remindersRunning = true;
  const result = { date: addDaysYmd(ymd, 1), envoyes: 0, deja: 0, ignores: 0, erreurs: 0 };
  try {
    const rows = await prisma.appointment.findMany({ where: { date: strToDate(result.date), status: 'confirmed' } });
    const catalog = await getServiceCatalog();
    for (const row of rows) {
      if (!isValidEmail(row.guestEmail)) { result.ignores++; continue; }
      const already = await prisma.eventLog.findFirst({ where: { type: 'rdv_reminder', appointmentId: row.id } });
      if (already) { result.deja++; continue; }
      const log = await prisma.eventLog.create({ data: { type: 'rdv_reminder', appointmentId: row.id, payload: { to: row.guestEmail } } });
      try {
        const booking = toBooking(row);
        const token = signApptToken(row.id, strToDate(result.date).getTime() + 3 * 86400000);
        const mail = buildReminderEmail(booking, catalog[row.serviceId] || SERVICES[row.serviceId], token);
        const ics = [{ filename: 'rendez-vous-reyce.ics', contentType: 'text/calendar; charset=UTF-8; method=PUBLISH', buffer: Buffer.from(buildIcs(booking, catalog[row.serviceId] || SERVICES[row.serviceId], row.stripeSessionId), 'utf8') }];
        await sendEmail(row.guestEmail, mail.subject, mail.html, ics, { replyTo: process.env.OWNER_EMAIL || process.env.GMAIL_USER });
        result.envoyes++;
        console.log(`[Rappel] ✓ ${maskEmail(row.guestEmail)} · ${result.date} ${row.startTime}`);
      } catch (err) {
        result.erreurs++;
        await prisma.eventLog.delete({ where: { id: log.id } }).catch(() => {});   // sera retenté au prochain passage
        console.error('[Rappel] ✗', safeMsg(err));
      }
    }
  } finally { remindersRunning = false; }
  return result;
}

/* Page « Je confirme ma venue » : lecture des détails puis confirmation (POST). */
app.get('/api/rdv/:token', publicLimiter, async (req, res) => {
  const t = verifyApptToken(req.params.token);
  if (!t) return res.status(400).json({ error: 'Lien invalide ou expiré.' });
  const row = await prisma.appointment.findUnique({ where: { id: t.id } });
  if (!row) return res.status(404).json({ error: 'Rendez-vous introuvable.' });
  const cat = SERVICES[row.serviceId];
  res.json({ firstName: row.guestFirstName, serviceName: cat ? cat.name : row.serviceId, date: dateToStr(row.date), time: row.startTime,
             cancelled: row.status === 'cancelled', confirmed: /Présence confirmée par le client/.test(row.internalNotes || '') });
});
app.post('/api/rdv/confirm', publicLimiter, express.json({ limit: '2kb' }), async (req, res) => {
  const t = verifyApptToken(req.body && req.body.token);
  if (!t) return res.status(400).json({ error: 'Lien invalide ou expiré.' });
  const row = await prisma.appointment.findUnique({ where: { id: t.id } });
  if (!row) return res.status(404).json({ error: 'Rendez-vous introuvable.' });
  if (row.status === 'cancelled') return res.status(409).json({ error: 'Ce rendez-vous a été annulé. Appelez-nous au 07 63 00 43 85.' });
  const notes = row.internalNotes || '';
  if (!/Présence confirmée par le client/.test(notes)) {
    const stamp = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' }).format(new Date());
    await prisma.appointment.update({ where: { id: row.id }, data: { internalNotes: (notes ? notes + '\n' : '') + `[auto] Présence confirmée par le client le ${stamp}` } });
    await prisma.eventLog.create({ data: { type: 'rdv_presence_confirmee', appointmentId: row.id } }).catch(() => {});
  }
  const cat = SERVICES[row.serviceId];
  res.json({ ok: true, firstName: row.guestFirstName, serviceName: cat ? cat.name : row.serviceId, date: dateToStr(row.date), time: row.startTime });
});

/* Déclenchement manuel par l'administrateur : POST /api/admin/run-reminders { force: true, now: "2026-11-02T17:30:00+01:00" } */
app.post('/api/admin/run-reminders', async (req, res) => {
  const b = req.body || {};
  res.json(await runReminders({ force: !!b.force, now: b.now ? new Date(b.now) : undefined }));
});
if (process.env.REMINDERS_DISABLED !== '1') {
  setInterval(() => runReminders().catch(err => console.error('[Rappel] erreur du passage :', safeMsg(err))), 30 * 60 * 1000).unref();
  setTimeout(() => runReminders().catch(err => console.error('[Rappel] erreur du passage :', safeMsg(err))), 90 * 1000).unref();
}

// ============================================================
// Événements (invitations, réponses, jour J ; page /soiree et onglet « Événements » du CRM) — voir events.js
// ============================================================
require('./events')(app, { prisma, express, rateLimit, sendEmail, escapeHtml, cleanText, cleanPhone, isValidEmail, safeMsg });

// ============================================================
// 404 — page introuvable (page 404.html pour une page, texte brut pour l'API et les fichiers : voir sendNotFound)
// ============================================================
app.use((req, res) => sendNotFound(req, res));

// ============================================================
// Erreurs Multer (photos trop lourdes / trop nombreuses)
// ============================================================
app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const msg = err.code === 'LIMIT_FILE_SIZE'
      ? 'Photo trop lourde (6 Mo max par photo).'
      : err.code === 'LIMIT_FILE_COUNT'
      ? '3 photos maximum.'
      : 'Erreur lors de l\'envoi des photos.';
    return res.status(400).json({ error: msg });
  }
  next(err);
});

// ============================================================
// Filet de sécurité final — toute erreur non gérée plus haut (ex. base de
// données injoignable) répond 500 au lieu de laisser la requête sans
// réponse ou de faire planter le serveur.
// ============================================================
app.use((err, req, res, next) => {
  const st = Number(err && (err.status || err.statusCode));                         // corps trop gros, JSON mal formé… : erreur du visiteur, pas du serveur
  if (st >= 400 && st < 500 && !res.headersSent) return res.status(st).json({ ok: false, error: st === 413 ? 'Message trop volumineux.' : 'Requête invalide.' });
  console.error('[Erreur non gérée]', req.method, req.path.replace(/\/invite\/[a-z0-9]+/i, '/invite/***'), safeMsg(err));
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Erreur serveur, veuillez réessayer.' });
});

// ============================================================
// Filet de sécurité process — une erreur async non rattrapée par le
// middleware ci-dessus (ex. dans un .catch() manquant, un callback hors
// requête) peut faire planter tout le process Node, ce qui se traduit
// côté visiteur par un 502 (Railway ne trouve plus de process derrière le
// proxy) au lieu d'un 500 propre. On journalise et on continue au lieu de
// laisser le process s'arrêter — c'est l'explication la plus probable
// pour un 502 signalé mais non reproductible directement.
// ============================================================
process.on('unhandledRejection', (reason) => {
  console.error('[unhandledRejection]', safeMsg(reason));
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', safeMsg(err));
});

// ============================================================
ensureAllServices()
  .then(n => { if (n) console.log(`[Catalogue] ${n} prestation(s) manquante(s) créée(s) en base.`); })
  .catch(err => console.error('[Catalogue] Création des prestations impossible :', safeMsg(err)));

app.listen(PORT, () => {
  console.log(`\n  REYCE — Serveur démarré`);
  console.log(`  → http://localhost:${PORT}\n`);
  if (!process.env.GMAIL_CLIENT_ID || !process.env.GMAIL_REFRESH_TOKEN) {
    console.log('  ⚠  Gmail OAuth2 non configuré — emails désactivés\n');
  } else {
    console.log(`  ✓  Gmail OAuth2 configuré → ${process.env.GMAIL_USER}\n`);
  }
});
