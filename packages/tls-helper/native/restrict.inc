// Included inside set_ciphersuite_list in the private shared library.
// Intersect with suites already enabled by GnuTLS. Never add a suite.
{
    #include "suites.h"
    const gnutls_cipher_suite_entry_st *allowed[sizeof suites / sizeof *suites];
    unsigned count = 0;
    for (unsigned a = 0; a < sizeof suites / sizeof *suites; ++a) {
        for (unsigned b = 0; b < priority_cache->cs.size; ++b) {
            const gnutls_cipher_suite_entry_st *entry = priority_cache->cs.entry[b];
            if (entry->id[0] * 256 + entry->id[1] == suites[a]) {
                allowed[count++] = entry;
                break;
            }
        }
    }
    memcpy(priority_cache->cs.entry, allowed, count * sizeof *allowed);
    priority_cache->cs.size = count;
}
