#pragma once
// NOT real signatures: "signed" here means r is SHA-256(key, hash) and s is SHA-256(hash, key), which
// is enough to test what the gate does with a good or a bad one. The real mathematics is tested by
// scripts/verify-update-emu.mjs.
#include "sha256.h"
#define MBEDTLS_ECP_DP_SECP256R1 3
struct mbedtls_ecp_group {}; struct mbedtls_ecp_point { uint8_t b[65]; }; struct mbedtls_mpi { uint8_t b[32]; };
inline void mbedtls_ecp_group_init(mbedtls_ecp_group*) {} inline void mbedtls_ecp_group_free(mbedtls_ecp_group*) {} inline void mbedtls_ecp_point_init(mbedtls_ecp_point*) {} inline void mbedtls_ecp_point_free(mbedtls_ecp_point*) {} inline void mbedtls_mpi_init(mbedtls_mpi*) {} inline void mbedtls_mpi_free(mbedtls_mpi*) {}
inline int mbedtls_ecp_group_load(mbedtls_ecp_group*, int) { return 0; }
inline int mbedtls_mpi_read_binary(mbedtls_mpi* m, const uint8_t* d, size_t) { memcpy(m->b, d, 32); return 0; }
inline int mbedtls_ecp_point_read_binary(const mbedtls_ecp_group*, mbedtls_ecp_point* q, const uint8_t* d, size_t) { memcpy(q->b, d, 65); return 0; }
inline int mbedtls_ecp_check_pubkey(const mbedtls_ecp_group*, const mbedtls_ecp_point*) { return 0; }
inline void simSign(const uint8_t* key, const uint8_t* h, uint8_t* rs) { uint8_t b[97]; memcpy(b, key, 65); memcpy(b + 65, h, 32); mbedtls_sha256(b, 97, rs, 0); memcpy(b, h, 32); memcpy(b + 32, key, 65); mbedtls_sha256(b, 97, rs + 32, 0); }
inline int mbedtls_ecdsa_verify(mbedtls_ecp_group*, const uint8_t* h, size_t, const mbedtls_ecp_point* q, const mbedtls_mpi* r, const mbedtls_mpi* s) { cur->t += 200000; uint8_t rs[64]; simSign(q->b, h, rs); return memcmp(rs, r->b, 32) || memcmp(rs + 32, s->b, 32) ? 1 : 0; }
static const uint8_t UPD_KEYS[][65] = {{4, 1, 2, 3, 4, 5}};      // in place of update_key.h
