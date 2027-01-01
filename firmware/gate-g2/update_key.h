// The public half of the key that signs gate updates. A gate takes an update only if it was
// signed with the private half, which is never in this project. Written by:
//   node scripts/gate-key.mjs new
#error "No signing key yet. Run: node scripts/gate-key.mjs new   (docs/SIGNING-KEY.md)"
