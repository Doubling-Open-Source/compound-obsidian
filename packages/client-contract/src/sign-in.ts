const base64url = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export const shortCodeLetters = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function shortCodeOf(challenge: string): string {
	if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new Error('That is not a challenge.');
	let bits = 0;
	for (const character of challenge.slice(0, 5)) bits = bits * 64 + base64url.indexOf(character);
	let code = '';
	for (let place = 5; place >= 0; place--) {
		code += shortCodeLetters[Math.floor(bits / 32 ** place) % 32];
	}
	return code;
}
