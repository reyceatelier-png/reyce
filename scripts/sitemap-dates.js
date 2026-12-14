#!/usr/bin/env node
/* REYCE — dates du plan du site (sitemap.xml).
 *
 * Google se sert de <lastmod> pour savoir quelles pages revisiter. Une date fausse
 * (toutes les pages au même jour) finit par être ignorée. Ce script met donc dans
 * <lastmod> la vraie date de dernière modification de chaque page, lue dans git.
 * Une page modifiée mais pas encore commitée prend la date du jour (heure de Paris).
 *
 *   node scripts/sitemap-dates.js           met à jour sitemap.xml
 *   node scripts/sitemap-dates.js --check   liste les dates à corriger (code 1 s'il y en a)
 *
 * À lancer juste avant chaque commit qui touche des pages. Nécessite l'historique
 * complet (pas de clone « --depth 1 »).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SITEMAP = path.join(ROOT, 'sitemap.xml');
const BASE = 'https://www.reyce.fr';
const git = args => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

if (git(['rev-parse', '--is-shallow-repository']) === 'true') {
  console.error('Historique incomplet (clone --depth) : impossible de dater les pages. Faire un clone complet.');
  process.exit(2);
}

function fichierDe(loc) {
  let p = loc.replace(BASE, '').replace(/^\/+|\/+$/g, '');
  if (!p) return 'index.html';
  return p.endsWith('.html') ? p : p + '.html';
}

const aujourdhui = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' }); // AAAA-MM-JJ
// Pages modifiées pas encore enregistrées. Sortie lue telle quelle (sans trim) : le trim enlevait
// l'espace du début de la 1re ligne (« M fichier ») et faisait perdre la 1re lettre de son nom.
const enCours = new Set(execFileSync('git', ['status', '--porcelain', '-z', '--', '*.html'], { cwd: ROOT, encoding: 'utf8' })
  .split('\0').filter(Boolean).map(l => l.slice(3)));

function dateDe(fichier) {
  if (enCours.has(fichier)) return aujourdhui;
  return git(['log', '-1', '--format=%cd', '--date=format-local:%Y-%m-%d', '--', fichier]);
}

const verifier = process.argv[2] === '--check';
const xml = fs.readFileSync(SITEMAP, 'utf8');
let changees = 0;
const absentes = [];
const nouveau = xml.replace(/(<loc>([^<]+)<\/loc>\s*<lastmod>)([^<]+)(<\/lastmod>)/g, (m, avant, loc, ancienne, apres) => {
  const fichier = fichierDe(loc);
  if (!fs.existsSync(path.join(ROOT, fichier))) { absentes.push(loc); return m; }
  const date = dateDe(fichier);
  if (!date || date === ancienne) return m;
  changees++;
  if (verifier) console.log(`${loc} : ${ancienne} → ${date}`);
  return avant + date + apres;
});

if (absentes.length) console.log('Adresses sans fichier (laissées telles quelles) :\n  ' + absentes.join('\n  '));
if (verifier) {
  console.log(changees ? `${changees} date(s) à mettre à jour.` : '✓ Toutes les dates du plan du site sont à jour.');
  process.exit(changees || absentes.length ? 1 : 0);
}
if (changees) fs.writeFileSync(SITEMAP, nouveau);
console.log(changees ? `sitemap.xml : ${changees} date(s) mise(s) à jour.` : 'sitemap.xml : déjà à jour.');
