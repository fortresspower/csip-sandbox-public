#define _GNU_SOURCE
#include <arpa/inet.h>
#include <curl/curl.h>
#include <fcntl.h>
#include <errno.h>
#include <gnutls/gnutls.h>
#include <openssl/err.h>
#include <openssl/pem.h>
#include <openssl/sha.h>
#include <openssl/x509v3.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>
#include "suites.h"

#define REQUIRE(x) do { if (!(x)) { fprintf(stderr, "check %d\n", __LINE__); _exit(2); } } while (0)
#define SET(opt, val) REQUIRE(curl_easy_setopt(e, CURLOPT_##opt, val) == CURLE_OK)
#define MAX_FRAME (8u << 20)
#define MAX_HEADERS (64u << 10)
#define SLOTS 192 // TOTAL in supervisor.ts
#define KEEP_MS 15000
#define WRITE_KEEP_MS 2000
#define FILES (3 * SLOTS + 64) // Socket, certificate and key of each place, and the helper's own
#define READY "CSIP/3 curl/8.24.0 GnuTLS/3.8.14 OpenSSL/3.5.10"
#define COMMON "NORMAL:-VERS-ALL:+VERS-TLS1.3:+VERS-TLS1.2:+DHE-DSS:" \
    "-CIPHER-ALL:+AES-128-GCM:+AES-256-GCM:+CHACHA20-POLY1305:" \
    "+AES-128-CCM:+AES-256-CCM:+AES-128-CBC:+AES-256-CBC:+SHA256:+SHA384:%PROFILE_MEDIUM:" \
    "-SIGN-RSA-SHA1:-SIGN-ECDSA-SHA1:-SIGN-DSA-SHA1:" \
    "-GROUP-FFDHE4096:-GROUP-FFDHE6144:-GROUP-FFDHE8192"
static const char *priority[] = {COMMON, COMMON ":+AES-128-CCM-8"};

struct bytes { unsigned char *p; size_t n; };
enum reason { OK, PIN, SESSION, DER, EKU, CONSTRAINTS, MAPPINGS, HEADERS, BODY };
// A place is free, serves the request id, or keeps the connection of its last request.
// It has a connection cache of its own (keep), which only a request with the same
// owner gets: transport, IEEE field, port, address, certificate, key and roots.
struct job {
    CURL *easy;
    CURLSH *keep;
    uint32_t lane, answered;
    unsigned char owner[SHA256_DIGEST_LENGTH];
    int64_t idle, ends;
    uint32_t id, policy, port, limit, write, sent, alert;
    enum reason reason;
    int cert, key, family, verify;
    char cert_path[40], key_path[40];
    X509_STORE *roots;
    char *host;
    unsigned char address[16];
    char version[24], suite[128];
    struct curl_slist *connect, *headers;
    gnutls_session_t session;
    size_t head, body, rest;
    struct bytes raw;
};
static struct job jobs[SLOTS];
static CURLM *multi;

static int64_t now_ms(void) {
    struct timespec t;
    REQUIRE(!clock_gettime(CLOCK_MONOTONIC, &t));
    return t.tv_sec * (int64_t)1000 + t.tv_nsec / 1000000;
}

static int sealed(const char *data, char path[40]) {
    int fd = memfd_create("csip", MFD_CLOEXEC | MFD_ALLOW_SEALING);
    size_t n = strlen(data);
    REQUIRE(fd >= 0 && n && write(fd, data, n) == (ssize_t)n);
    REQUIRE(!fcntl(fd, F_ADD_SEALS, F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL));
    snprintf(path, 40, "/proc/self/fd/%d", fd);
    REQUIRE(!access(path, R_OK));
    return fd;
}

static void self_test(void) {
    struct rlimit zero = {0, 0}, files;
    REQUIRE(!getrlimit(RLIMIT_NOFILE, &files));
    if (files.rlim_cur < FILES) files.rlim_cur = files.rlim_max < FILES ? files.rlim_max : FILES;
    REQUIRE(files.rlim_cur >= FILES && !setrlimit(RLIMIT_NOFILE, &files));
    REQUIRE(!setrlimit(RLIMIT_CORE, &zero));
    // Also covers dumps piped to a program, and hides memory and files from other processes of the user.
    REQUIRE(!prctl(PR_SET_DUMPABLE, 0) && !prctl(PR_GET_DUMPABLE));
    REQUIRE(!curl_global_init(CURL_GLOBAL_DEFAULT));
    const curl_version_info_data *v = curl_version_info(CURLVERSION_NOW);
    REQUIRE(!strcmp(v->version, "8.24.0") && v->ssl_version &&
            !strcmp(v->ssl_version, "GnuTLS/3.8.14"));
    REQUIRE(OPENSSL_init_crypto(OPENSSL_INIT_NO_LOAD_CONFIG, NULL) &&
            !strcmp(OpenSSL_version(OPENSSL_VERSION_STRING), "3.5.10"));
    char path[40];
    close(sealed("test", path));
    for (unsigned p = 0; p < 2; ++p) {
        gnutls_priority_t cache;
        REQUIRE(!gnutls_priority_init(&cache, priority[p], NULL));
        unsigned count = sizeof suites / sizeof *suites - 1 + p, index;
        for (unsigned i = 0; i < count; ++i) {
            unsigned char id[2];
            REQUIRE(!gnutls_priority_get_cipher_suite_index(cache, i, &index));
            REQUIRE(gnutls_cipher_suite_info(index, id, NULL, NULL, NULL, NULL));
            REQUIRE(id[0] * 256 + id[1] == suites[i]);
        }
        REQUIRE(gnutls_priority_get_cipher_suite_index(cache, count, &index)
                == GNUTLS_E_REQUESTED_DATA_NOT_AVAILABLE);
        gnutls_priority_deinit(cache);
    }
}

// Check the actual sockaddr before connect, then the connected peer before HTTP.
static curl_socket_t open_socket(void *arg, curlsocktype purpose, struct curl_sockaddr *a) {
    struct job *j = arg;
    if (j->write && j->sent) return CURL_SOCKET_BAD; // See before_http.
    const struct sockaddr_in *v4 = (const void *)&a->addr;
    const struct sockaddr_in6 *v6 = (const void *)&a->addr;
    int ipv4 = j->family == AF_INET;
    if (purpose != CURLSOCKTYPE_IPCXN || a->family != j->family ||
        ntohs(ipv4 ? v4->sin_port : v6->sin6_port) != j->port ||
        memcmp(j->address, ipv4 ? (const void *)&v4->sin_addr : (const void *)&v6->sin6_addr, ipv4 ? 4 : 16)) {
        j->reason = PIN;
        return CURL_SOCKET_BAD;
    }
    return socket(a->family, a->socktype | SOCK_CLOEXEC, a->protocol);
}

// Parsing the public roots costs more than a handshake, so keep the last bundles.
static X509_STORE *trust(const char *pem) {
    static struct { char *pem; X509_STORE *store; } kept[8];
    static unsigned oldest;
    for (unsigned i = 0; i < 8; ++i) {
        if (kept[i].pem && !strcmp(kept[i].pem, pem)) {
            REQUIRE(X509_STORE_up_ref(kept[i].store));
            return kept[i].store;
        }
    }
    X509_STORE *store = X509_STORE_new();
    BIO *in = BIO_new_mem_buf(pem, -1);
    X509 *crt;
    REQUIRE(store && in);
    while ((crt = PEM_read_bio_X509_AUX(in, NULL, NULL, ""))) {
        REQUIRE(X509_STORE_add_cert(store, crt));
        X509_free(crt);
    }
    BIO_free(in);
    ERR_clear_error();
    free(kept[oldest].pem);
    X509_STORE_free(kept[oldest].store);
    kept[oldest].pem = strdup(pem);
    kept[oldest].store = store;
    REQUIRE(kept[oldest].pem && X509_STORE_up_ref(store));
    oldest = (oldest + 1) % 8;
    return store;
}

static enum reason intermediate(const X509 *crt) {
    static const int nids[] = {NID_ext_key_usage, NID_name_constraints, NID_policy_mappings};
    for (unsigned i = 0; i < 3; ++i) {
        for (int at = -1; (at = X509_get_ext_by_NID(crt, nids[i], at)) >= 0;) {
            if (i || X509_EXTENSION_get_critical(X509_get_ext(crt, at))) return EKU + i;
        }
    }
    return OK;
}

// A kept connection ends with the first certificate that it relies on.
static void ends_with(struct job *j, const X509 *crt) {
    struct tm tm;
    int64_t end = ASN1_TIME_to_tm(X509_get0_notAfter(crt), &tm) ? timegm(&tm) : 0;
    if (end < j->ends) j->ends = end;
}

static int sent_by_peer(STACK_OF(X509) *sent, const X509 *crt) {
    for (int i = 0; i < sk_X509_num(sent); ++i) if (sk_X509_value(sent, i) == crt) return 1;
    return 0;
}

// The rules of the default Node transport: OpenSSL builds and checks the path.
// Only a self-signed certificate of the bundle can end it, the others are
// material. Purpose, dates, strength and host name are checked on that path,
// and the IEEE 2030.5 rules on each of its intermediates.
// Checked during the handshake and again before HTTP.
static int check(gnutls_session_t s, struct job *j, gnutls_certificate_credentials_t trusted) {
    unsigned count = 0;
    const gnutls_datum_t *der = gnutls_certificate_get_peers(s, &count);
    STACK_OF(X509) *sent = sk_X509_new_null();
    X509_STORE_CTX *ctx = X509_STORE_CTX_new();
    REQUIRE(sent && ctx);
    // A closed session's address can come back in another slot.
    for (int i = 0; i < SLOTS; ++i) if (jobs[i].session == s) jobs[i].session = NULL;
    j->session = s;
    j->verify = X509_V_OK;
    j->reason = DER;
    if (!der || !count) goto done;
    for (unsigned i = 0; i < count; ++i) {
        const unsigned char *p = der[i].data;
        X509 *crt = d2i_X509(NULL, &p, der[i].size);
        if (!crt) goto done;
        REQUIRE(sk_X509_push(sent, crt));
        if (p != der[i].data + der[i].size) goto done;
    }
    REQUIRE(X509_STORE_CTX_init(ctx, j->roots, sk_X509_value(sent, 0), sent));
    REQUIRE(X509_STORE_CTX_set_default(ctx, "ssl_server"));
    X509_VERIFY_PARAM *param = X509_STORE_CTX_get0_param(ctx);
    X509_VERIFY_PARAM_set_auth_level(param, 2);
    REQUIRE(X509_VERIFY_PARAM_set1_ip_asc(param, j->host) ||
            X509_VERIFY_PARAM_set1_host(param, j->host, 0));
    j->reason = OK;
    if (X509_verify_cert(ctx) != 1) {
        j->verify = X509_STORE_CTX_get_error(ctx);
        if (j->verify == X509_V_OK) j->verify = X509_V_ERR_UNSPECIFIED;
        goto done;
    }
    STACK_OF(X509) *path = X509_STORE_CTX_get0_chain(ctx);
    int last = sk_X509_num(path) - 1;
    for (int i = 0; i <= last; ++i) ends_with(j, sk_X509_value(path, i));
    for (int i = 1; j->policy && i < last && j->reason == OK; ++i) j->reason = intermediate(sk_X509_value(path, i));
    // curl lets GnuTLS check the path as well. Reading a whole bundle for that costs
    // more than all the rest, so it gets only what this path took from the bundle.
    for (int i = 0; trusted && i <= last && j->reason == OK; ++i) {
        X509 *crt = sk_X509_value(path, i);
        if (i < last && sent_by_peer(sent, crt)) continue;
        gnutls_datum_t one = {NULL, 0};
        int size = i2d_X509(crt, &one.data);
        REQUIRE(size > 0);
        one.size = size;
        if (gnutls_certificate_set_x509_trust_mem(trusted, &one, GNUTLS_X509_FMT_DER) < 0) j->reason = DER;
        OPENSSL_free(one.data);
    }
done:
    X509_STORE_CTX_free(ctx);
    sk_X509_pop_free(sent, X509_free);
    ERR_clear_error();
    return j->verify != X509_V_OK || j->reason != OK;
}

// Called by verify.inc
int csip_check_peer(gnutls_session_t s, void *request) {
    gnutls_certificate_credentials_t own = NULL;
    REQUIRE(!gnutls_credentials_get(s, GNUTLS_CRD_CERTIFICATE, (void **)&own) && own);
    ((struct job *)request)->raw.n = ((struct job *)request)->alert = 0; // A new connection starts a new answer.
    return check(s, request, own);
}

static int no_renegotiation(gnutls_session_t s, unsigned type, unsigned when,
                            unsigned incoming, const gnutls_datum_t *message) {
    return GNUTLS_E_UNEXPECTED_HANDSHAKE_PACKET;
}

static int before_http(void *arg, char *ip, char *local, int port, int local_port) {
    struct job *j = arg;
    unsigned char peer[16];
    struct curl_tlssessioninfo *tls = NULL;
    // curl repeats a request, also a write, when a kept connection ends before the answer.
    // A write starts once. Its result is then unknown.
    if (j->write && j->sent) return 1;
    j->reason = PIN;
    if (port != (int)j->port || inet_pton(j->family, ip, peer) != 1 ||
        memcmp(peer, j->address, j->family == AF_INET ? 4 : 16)) return 1;
    j->reason = SESSION;
    if (curl_easy_getinfo(j->easy, CURLINFO_TLS_SSL_PTR, &tls) || !tls ||
        !tls->internals || tls->backend != CURLSSLBACKEND_GNUTLS) return 1;
    gnutls_session_t s = tls->internals;
    const char *version = gnutls_protocol_get_name(gnutls_protocol_get_version(s));
    const char *suite = gnutls_ciphersuite_get(s);
    if (!version || !suite || gnutls_session_is_resumed(s)) return 1;
    snprintf(j->version, sizeof j->version, "%s", version);
    snprintf(j->suite, sizeof j->suite, "%s", suite);
    if (check(s, j, NULL)) return 1;
    gnutls_handshake_set_hook_function(s, GNUTLS_HANDSHAKE_CLIENT_HELLO,
                                       GNUTLS_HOOK_PRE, no_renegotiation);
    j->reason = OK;
    j->sent = 1; // From here onward a write may have reached the peer.
    return 0;
}

static void append(struct bytes *b, const void *data, size_t n) {
    if (!n) return;
    b->p = realloc(b->p, b->n + n);
    REQUIRE(b->p);
    memcpy(b->p + b->n, data, n);
    b->n += n;
}

static int within(struct job *j, size_t *used, size_t n, size_t max, enum reason reason) {
    if (n > max - *used) {
        j->reason = reason;
        return 0;
    }
    *used += n;
    return 1;
}

// Keeps the number of an alert before the answer, which can be about the client certificate.
// Our check of the server has set the session before that certificate leaves.
static void note(gnutls_session_t s, ssize_t result) {
    if (result != GNUTLS_E_FATAL_ALERT_RECEIVED) return;
    for (struct job *j = jobs; j < jobs + SLOTS; ++j) if (j->session == s && !j->raw.n) j->alert = gnutls_alert_get(s);
}

int __real_gnutls_handshake(gnutls_session_t s);
int __wrap_gnutls_handshake(gnutls_session_t s) {
    int result = __real_gnutls_handshake(s);
    note(s, result);
    return result;
}

// curl ends the exchange and enforces the limits. The decrypted bytes go to
// Node, whose own HTTP parser decides what is an answer. Linked in place of the
// function that curl calls.
ssize_t __real_gnutls_record_recv(gnutls_session_t s, void *data, size_t n);
ssize_t __wrap_gnutls_record_recv(gnutls_session_t s, void *data, size_t n) {
    ssize_t got = __real_gnutls_record_recv(s, data, n);
    note(s, got);
    for (struct job *j = jobs; j < jobs + SLOTS; ++j) {
        if (j->session != s) continue;
        // curl reads no further than the body, and before the next request it looks only at the socket.
        j->rest = gnutls_record_check_pending(s);
        if (got <= 0) return got;
        size_t used = j->raw.n;
        // Room for the framing of small chunks
        if (!within(j, &used, got, MAX_HEADERS + 2 * (size_t)j->limit, BODY)) return GNUTLS_E_RECEIVED_ILLEGAL_PARAMETER;
        append(&j->raw, data, got);
    }
    return got;
}

static size_t header(char *p, size_t size, size_t n, void *arg) {
    struct job *j = arg;
    return within(j, &j->head, size * n, MAX_HEADERS, HEADERS) ? size * n : CURL_WRITEFUNC_ERROR;
}

static size_t body(char *p, size_t size, size_t n, void *arg) {
    struct job *j = arg;
    return within(j, &j->body, size * n, j->limit, BODY) ? size * n : CURL_WRITEFUNC_ERROR;
}

// Big-endian frame length, then request ID. An ID alone cancels that request.
// Control strings are NUL-terminated. The remaining bytes are the HTTP body.
static uint32_t number(struct bytes *b) {
    uint32_t v;
    REQUIRE(b->n >= 4);
    memcpy(&v, b->p, 4);
    b->p += 4;
    b->n -= 4;
    return ntohl(v);
}

static char *field(struct bytes *b, size_t max) {
    char *start = (char *)b->p;
    char *end = memchr(start, 0, b->n);
    REQUIRE(end && end > start && (size_t)(end - start) <= max);
    b->p += end - start + 1;
    b->n -= end - start + 1;
    return start;
}

static void add(struct curl_slist **list, const char *value) {
    *list = curl_slist_append(*list, value);
    REQUIRE(*list);
}

static void finish(struct job *j, CURLcode code);

static void release(struct job *j) {
    if (j->keep) REQUIRE(curl_share_cleanup(j->keep) == CURLSHE_OK); // Closes the connection
    X509_STORE_free(j->roots);
    curl_free(j->host);
    close(j->cert);
    close(j->key);
    *j = (struct job){0};
}

static int expired(const struct job *j) {
    return now_ms() - j->idle >= KEEP_MS || time(NULL) >= j->ends;
}

// Everything but DELETE takes the kept connection of the same owner that was used last, a
// write only shortly after that use. curl itself drops one that has ended or has unexpected
// input, and opens and checks a new one. Everything else gets a free place, or that
// of the connection which has been idle for the longest time.
static struct job *place(uint32_t lane, const unsigned char *owner, const char *host, unsigned method) {
    struct job *empty = NULL, *oldest = NULL, *best = NULL;
    for (struct job *j = jobs; j < jobs + SLOTS; ++j) {
        int kept = j->keep && !j->id && !j->answered;
        if (method < 3 && kept && j->lane == lane) {
            if (!expired(j) && !memcmp(j->owner, owner, sizeof j->owner) && !strcmp(j->host, host)) {
                if (!best || j->idle > best->idle) best = j;
            } else {
                release(j); // Outdated, or the transport now uses another address.
                kept = 0;
            }
        }
        if (kept && (!oldest || j->idle < oldest->idle)) oldest = j;
        if (!j->id && !j->answered && !j->keep) empty = j;
    }
    if (best && (!method || now_ms() - best->idle < WRITE_KEEP_MS)) return best;
    if (best) release(empty = best); // Replaced, so that a transport keeps no more than it uses at once.
    if (!empty && oldest) release(empty = oldest);
    REQUIRE(empty);
    return empty;
}

// REQUIRE here holds only for what encode() has checked and for the helper's
// own settings. A value chosen by a host or server must fail its request alone.
static void start(uint32_t id, struct bytes b) {
    static const char *methods[] = {"GET", "PUT", "POST", "DELETE"};
    unsigned method = number(&b), ms = number(&b), limit = number(&b);
    unsigned char *from = b.p, owner[SHA256_DIGEST_LENGTH];
    unsigned lane = number(&b), policy = number(&b), port = number(&b);
    REQUIRE(method < 4 && policy < 2 && ms && ms <= INT32_MAX && lane &&
            limit && limit <= MAX_FRAME && port && port <= 65535);
    char *ip = field(&b, INET6_ADDRSTRLEN);
    char *cert = field(&b, 1 << 20), *key = field(&b, 1 << 20), *ca = field(&b, 2 << 20);
    REQUIRE(SHA256(from, b.p - from, owner));
    char *url = field(&b, MAX_HEADERS), *host = NULL;
    REQUIRE(!strncmp(url, "https://", 8));
    CURLU *parsed = curl_url();
    REQUIRE(parsed);
    CURLUcode bad = curl_url_set(parsed, CURLUPART_URL, url, 0);
    if (!bad) bad = curl_url_get(parsed, CURLUPART_HOST, &host, 0);
    curl_url_cleanup(parsed);
    REQUIRE(bad != CURLUE_OUT_OF_MEMORY);
    size_t end = host ? strlen(host) : 0;
    if (host && *host == '[') {
        host[end - 1] = 0;
        memmove(host, host + 1, end - 1);
    } else if (end > 1 && host[end - 1] == '.') host[end - 1] = 0;
    struct job *j = place(lane, owner, host ? host : "", method);
    if (j->keep) curl_free(host);
    else {
        *j = (struct job){.lane = lane, .policy = policy, .port = port, .host = host, .ends = INT64_MAX};
        memcpy(j->owner, owner, sizeof owner);
        j->family = strchr(ip, ':') ? AF_INET6 : AF_INET;
        REQUIRE(inet_pton(j->family, ip, j->address) == 1);
        j->cert = sealed(cert, j->cert_path);
        j->key = sealed(key, j->key_path);
        j->roots = trust(ca);
        BIO *in = BIO_new_mem_buf(cert, -1);
        REQUIRE(in);
        for (X509 *crt; (crt = PEM_read_bio_X509(in, NULL, NULL, "")); X509_free(crt)) ends_with(j, crt);
        BIO_free(in);
        ERR_clear_error();
        if (method < 3) REQUIRE((j->keep = curl_share_init()) &&
            curl_share_setopt(j->keep, CURLSHOPT_SHARE, CURL_LOCK_DATA_CONNECT) == CURLSHE_OK);
    }
    j->id = id;
    j->write = method > 0;
    j->limit = limit;
    char pin[80];
    snprintf(pin, sizeof pin, j->family == AF_INET6 ? "::[%s]:%u" : "::%s:%u", ip, port);
    add(&j->connect, pin);
    CURL *e = j->easy = curl_easy_init();
    REQUIRE(e);
    if (bad || *j->host == '.') {
        finish(j, CURLE_URL_MALFORMAT);
        return;
    }
    uint32_t count = number(&b);
    REQUIRE(count <= 128);
    size_t remaining = MAX_HEADERS;
    while (count--) {
        char *line = field(&b, remaining);
        REQUIRE(!strpbrk(line, "\r\n"));
        remaining -= strlen(line);
        add(&j->headers, line);
    }
    add(&j->headers, "Expect:");
    SET(PRIVATE, j);
    SET(URL, url);
    SET(PROTOCOLS_STR, "https");
    SET(DISALLOW_USERNAME_IN_URL, 1L);
    SET(CONNECT_TO, j->connect);
    SET(OPENSOCKETFUNCTION, open_socket);
    SET(OPENSOCKETDATA, j);
    SET(FOLLOWLOCATION, 0L);
    SET(HTTP_VERSION, CURL_HTTP_VERSION_1_1);
    if (j->keep) SET(SHARE, j->keep);
    else {
        SET(FRESH_CONNECT, 1L);
        SET(FORBID_REUSE, 1L);
    }
    SET(SSL_SESSIONID_CACHE, 0L);
    SET(SSL_VERIFYPEER, 1L);
    // csip_check_peer matches the name as Node does, during the handshake and
    // before HTTP. The name rules of GnuTLS refuse some names Node accepts.
    SET(SSL_VERIFYHOST, 0L);
    SET(SSL_CIPHER_LIST, priority[j->policy]);
    SET(CAINFO, NULL);
    SET(CAPATH, NULL);
    SET(SSLCERT, j->cert_path);
    SET(SSLKEY, j->key_path);
    SET(PREREQFUNCTION, before_http);
    SET(PREREQDATA, j);
    SET(HTTPHEADER, j->headers);
    if (b.n || method == 1 || method == 2) {
        SET(POSTFIELDSIZE, (long)b.n);
        SET(COPYPOSTFIELDS, (char *)b.p);
    }
    SET(CUSTOMREQUEST, methods[method]);
    SET(HEADERFUNCTION, header);
    SET(HEADERDATA, j);
    SET(WRITEFUNCTION, body);
    SET(WRITEDATA, j);
    SET(TIMEOUT_MS, (long)ms);
    SET(NOSIGNAL, 1L);
    REQUIRE(curl_multi_add_handle(multi, e) == CURLM_OK);
}

// Only the supervisor can issue work. It keeps the slot until the full reply
// (including a cancel acknowledgement) has been read.
static struct bytes replies[SLOTS];
static unsigned first, queued;
static size_t written;

static void finish(struct job *j, CURLcode code) {
    long status = 0, verify = 0;
    curl_easy_getinfo(j->easy, CURLINFO_RESPONSE_CODE, &status);
    curl_easy_getinfo(j->easy, CURLINFO_SSL_VERIFYRESULT, &verify);
    // A refusal during the handshake reaches curl only as a failed handshake.
    if (j->verify) {
        code = CURLE_PEER_FAILED_VERIFICATION;
        verify = j->verify;
    } else if (j->reason && code == CURLE_SSL_CONNECT_ERROR) code = CURLE_ABORTED_BY_CALLBACK;
    REQUIRE(curl_multi_remove_handle(multi, j->easy) == CURLM_OK);
    curl_easy_cleanup(j->easy);
    curl_slist_free_all(j->headers);
    curl_slist_free_all(j->connect);
    REQUIRE(queued < SLOTS);
    struct bytes *out = &replies[(first + queued++) % SLOTS];
    uint32_t meta[] = {0, j->id, code, verify, status, j->reason, j->sent, j->alert,
                       strlen(j->version), strlen(j->suite)};
    if (code) j->raw.n = 0;
    meta[0] = sizeof meta - 4 + meta[8] + meta[9] + j->raw.n;
    for (unsigned i = 0; i < sizeof meta / 4; i++) meta[i] = htonl(meta[i]);
    append(out, meta, sizeof meta);
    append(out, j->version, strlen(j->version));
    append(out, j->suite, strlen(j->suite));
    append(out, j->raw.p, j->raw.n);
    free(j->raw.p);
    if (code || !j->keep || j->rest) {
        release(j);
        return;
    }
    // Kept for a while, but not used before Node has accepted the answer.
    j->easy = NULL;
    j->headers = j->connect = NULL;
    j->session = NULL;
    j->raw = (struct bytes){0};
    j->head = j->body = 0;
    j->sent = 0;
    j->answered = j->id;
    j->id = 0;
    j->idle = now_ms();
}

// Besides a request, which starts with its ID: 0 and a transport end its kept
// connections. An ID alone cancels the request or drops the connection of its
// answer, and an ID with 1 allows the next request on that connection.
static void dispatch(struct bytes b) {
    unsigned id = number(&b), short_frame = b.n <= 4, word = b.n == 4 ? number(&b) : 0;
    if (!short_frame) {
        REQUIRE(id);
        start(id, b);
        return;
    }
    REQUIRE(!b.n && (id ? word < 2 : word));
    for (struct job *j = jobs; j < jobs + SLOTS; ++j) {
        if (!id && j->keep && !j->id && j->lane == word) release(j);
        else if (id && j->id == id) {
            REQUIRE(!word);
            finish(j, CURLE_ABORTED_BY_CALLBACK);
            return;
        } else if (id && j->answered == id) {
            j->answered = 0;
            if (!word) release(j);
            return;
        }
    }
}

static void read_pipe(void) {
    static uint32_t size;
    static unsigned char *frame;
    static size_t used;
    size_t target = frame ? size : 4;
    unsigned char *p = frame ? frame : (unsigned char *)&size;
    ssize_t n = read(0, p + used, target - used);
    if (!n) _exit(used || frame ? 2 : 0);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    REQUIRE(n > 0);
    used += n;
    if (used < target) return;
    used = 0;
    if (!frame) {
        size = ntohl(size);
        REQUIRE(size >= 4 && size <= MAX_FRAME);
        frame = malloc(size);
        REQUIRE(frame);
    } else {
        dispatch((struct bytes){frame, size});
        explicit_bzero(frame, size);
        free(frame);
        frame = NULL;
    }
}

static void write_pipe(void) {
    struct bytes *b = replies + first;
    ssize_t n = write(1, b->p + written, b->n - written);
    if (n < 0 && (errno == EAGAIN || errno == EINTR)) return;
    REQUIRE(n > 0);
    written += n;
    if (written != b->n) return;
    free(b->p);
    *b = (struct bytes){0};
    first = (first + 1) % SLOTS;
    queued--;
    written = 0;
}

int main(void) {
    self_test();
    multi = curl_multi_init();
    REQUIRE(multi);
    uint32_t length = htonl(sizeof READY - 1);
    REQUIRE(write(1, &length, 4) == 4 && write(1, READY, sizeof READY - 1) == sizeof READY - 1);
    REQUIRE(!fcntl(0, F_SETFL, O_NONBLOCK) && !fcntl(1, F_SETFL, O_NONBLOCK));
    for (;;) {
        for (struct job *j = jobs; j < jobs + SLOTS; ++j) if (j->keep && !j->id && expired(j)) release(j);
        int running, left;
        REQUIRE(curl_multi_perform(multi, &running) == CURLM_OK);
        CURLMsg *message;
        while ((message = curl_multi_info_read(multi, &left))) {
            struct job *j = NULL;
            REQUIRE(!curl_easy_getinfo(message->easy_handle, CURLINFO_PRIVATE, &j) && j);
            finish(j, message->data.result);
        }
        struct curl_waitfd pipes[] = {{0, CURL_WAIT_POLLIN, 0}, {1, CURL_WAIT_POLLOUT, 0}};
        REQUIRE(!curl_multi_poll(multi, pipes, queued ? 2 : 1, 1000, NULL));
        if (pipes[0].revents) read_pipe();
        if (pipes[1].revents) write_pipe();
    }
}
