import crypto from 'node:crypto';
import fs from 'node:fs';

const TOKEN_PREFIX = 'ATS1';
const PRIVATE_KEY_ENV = 'AFRICA_TTS_LICENSE_PRIVATE_KEY';
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function readKeyText(value) {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${PRIVATE_KEY_ENV} is not configured.`);
  if (!text.includes('\n') && text.length < 4096) {
    try {
      if (fs.statSync(text).isFile()) return fs.readFileSync(text, 'utf8').trim();
    } catch {
      // Not a file path; treat it as the key material itself.
    }
  }
  return text;
}

function decodeKeyBytes(value) {
  const text = readKeyText(value);
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');

  const normalized = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const raw = Buffer.from(padded, 'base64');
  if (raw.length !== 32) {
    throw new Error(`${PRIVATE_KEY_ENV} must be a 32-byte Ed25519 key encoded as hex or base64.`);
  }
  return raw;
}

function signingKeyFrom(value) {
  return crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, decodeKeyBytes(value)]),
    format: 'der',
    type: 'pkcs8',
  });
}

function publicKeyBytesFrom(privateKey) {
  const spki = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  return spki.subarray(spki.length - 32);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function isLicenseSigningConfigured(env = process.env) {
  return Boolean(String(env[PRIVATE_KEY_ENV] || '').trim());
}

export function licensePublicKey(env = process.env) {
  const key = signingKeyFrom(env[PRIVATE_KEY_ENV]);
  return publicKeyBytesFrom(key).toString('base64');
}

export function signLicenseToken(payload, env = process.env) {
  const key = signingKeyFrom(env[PRIVATE_KEY_ENV]);
  const body = Buffer.from(canonicalJson(payload), 'utf8').toString('base64url');
  const signingInput = Buffer.from(`${TOKEN_PREFIX}.${body}`, 'ascii');
  const signature = crypto.sign(null, signingInput, key);
  return `${TOKEN_PREFIX}.${body}.${signature.toString('base64url')}`;
}

export function verifyLicenseToken(token, publicKey, env = process.env) {
  const keyText = publicKey || (env[PRIVATE_KEY_ENV] ? licensePublicKey(env) : '');
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    throw new Error('licence token is malformed');
  }
  const raw = decodeKeyBytes(keyText);
  const publicKeyObject = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
    format: 'der',
    type: 'spki',
  });
  const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii');
  const signature = Buffer.from(parts[2], 'base64url');
  if (!crypto.verify(null, signingInput, publicKeyObject, signature)) {
    throw new Error('licence signature is invalid');
  }
  return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}
