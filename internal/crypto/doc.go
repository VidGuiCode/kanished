// Package crypto implements Kanished's wire-level cryptography (docs/PROTOCOL.md §1–3, §9):
// base64url, keys, secrets, AES-256-GCM blobs, links, API tokens, the secrets of an AI connection and
// personal codes. It never logs and never puts secret input into errors.
package crypto
