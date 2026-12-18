`hash-wasm-argon2.cjs` is `dist/argon2.umd.min.js` from hash-wasm 4.13.0 (MIT, see `hash-wasm-LICENSE`),
bundled so the server keeps working with `git pull` and no `npm install`. FastFlare Data uses it for
Argon2id password hashing on Node versions without `crypto.argon2` (added in Node 24.7).
