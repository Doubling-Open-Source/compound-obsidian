import { digest } from 'lib0/hash/sha256';

let sha256: (bytes: Uint8Array) => Uint8Array = digest;
const encoder = new TextEncoder();

export function useSha256(hash: (bytes: Uint8Array) => Uint8Array): void {
	sha256 = hash;
}

const hex = (bytes: Uint8Array): string => {
	let out = '';
	for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
	return out;
};

export const sha256Hex = (value: string | Uint8Array): string =>
	hex(sha256(typeof value === 'string' ? encoder.encode(value) : value));

export const hashText = (value: string | Uint8Array): string => sha256Hex(value).slice(0, 32);
