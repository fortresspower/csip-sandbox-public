// Included before Curl_gtls_ctx_init in the private static library.
// GnuTLS calls this after the server certificate has arrived and before the
// client certificate leaves. A build without the checker refuses every peer.
extern __attribute__((weak)) int csip_check_peer(gnutls_session_t session, void *request);

static int csip_verify(gnutls_session_t session)
{
  struct Curl_cfilter *cf = gnutls_session_get_ptr(session);
  struct Curl_easy *data = cf ? CF_DATA_CURRENT(cf) : NULL;
  return csip_check_peer && data && !csip_check_peer(session, data->set.private_data) ?
    0 : GNUTLS_E_CERTIFICATE_ERROR;
}
