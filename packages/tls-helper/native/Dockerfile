FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
RUN apk add --no-cache gmp=6.3.0-r4 nettle=3.10.2-r0 libtasn1=4.21.0-r1 libunistring=1.4.2-r0 libcrypto3=3.5.10-r0

FROM base AS build
RUN apk add --no-cache build-base=0.5-r4 gcc=15.2.0-r9 binutils=2.45.1-r1 musl-dev=1.2.6-r7 \
    linux-headers=7.2.1-r0 perl=5.44.0-r0 curl=8.24.0-r0 nettle-dev=3.10.2-r0 libtasn1-dev=4.21.0-r1 libunistring-dev=1.4.2-r0 openssl-dev=3.5.10-r0
WORKDIR /build
RUN curl -fsSL https://www.gnupg.org/ftp/gcrypt/gnutls/v3.8/gnutls-3.8.14.tar.xz -o tls.tar.xz && \
    echo '7e2d258071f5db9620aa7ff34259331d004f7beafa3eb18560cfaf60acfbf02a  tls.tar.xz' | sha256sum -c - && tar xf tls.tar.xz
COPY restrict.inc suites.h gnutls-3.8.14/lib/
RUN cd gnutls-3.8.14 && \
    sed -i '/if (have_tls13 && (!have_ec || !have_dh || !have_hybrid))/i #include "restrict.inc"' lib/priority.c && \
    grep -q 'restrict.inc' lib/priority.c && \
    ./configure --prefix=/opt/csip --disable-static --without-p11-kit --without-idn --disable-libdane \
      --disable-cxx --disable-doc --disable-tools --disable-tests --disable-nls CFLAGS='-Os -g0' > /dev/null && \
    make -s -j3 && make -s install && cp COPYING.LESSERv2 /opt/csip/GnuTLS-LICENSE
COPY verify.inc ./
RUN curl -fsSL https://curl.se/download/curl-8.24.0.tar.xz -o curl.tar.xz && \
    echo 'fc2186817a3966cc99567da5d7284bcd5ed0538d654a634f666ebeeeebe4b174  curl.tar.xz' | sha256sum -c - && tar xf curl.tar.xz && \
    cp verify.inc curl-8.24.0/lib/vtls/ && cd curl-8.24.0 && \
    sed -i -e '/^CURLcode Curl_gtls_ctx_init(struct gtls_ctx \*gctx,$/i #include "verify.inc"' \
      -e '/^  gnutls_session_set_ptr(gctx->session, ssl_user_data);$/a \  gnutls_session_set_verify_function(gctx->session, csip_verify);' lib/vtls/gtls.c && \
    test "$(grep -c '^#include "verify.inc"$' lib/vtls/gtls.c)" = 1 && \
    test "$(grep -c 'set_verify_function(gctx->session, csip_verify);$' lib/vtls/gtls.c)" = 1 && \
    sed -i -e '/^#include "multiif.h"$/a #include "connect.h"' \
      -e '/^      infof(data, "Leftovers after chunking: %zu bytes", blen);$/a \      connclose(data->conn); /* as for bytes behind a Content-Length */' lib/http_chunks.c && \
    test "$(grep -A1 'Leftovers after chunking' lib/http_chunks.c | grep -c 'connclose(data->conn);')" = 1 && \
    PKG_CONFIG_PATH=/opt/csip/lib/pkgconfig ./configure --prefix=/opt/csip \
      --with-gnutls=/opt/csip --without-openssl --disable-shared --enable-static --disable-docs --disable-manual \
      --without-libpsl --without-libidn2 --without-zlib --without-brotli --without-zstd --without-nghttp2 \
      --disable-ldap --disable-ldaps --disable-proxy --disable-dict --disable-file --disable-ftp --disable-gopher \
      --disable-imap --disable-mqtt --disable-pop3 --disable-rtsp --disable-smtp --disable-telnet --disable-tftp \
      --disable-websockets --without-ca-bundle --without-ca-path CFLAGS='-Os -g0' > /dev/null && \
    make -s -j3 && make -s install && cp COPYING /opt/csip/curl-LICENSE
COPY helper.c suites.h ./
RUN cc -std=c11 -Os -Wall -Werror -fstack-protector-strong -I/opt/csip/include helper.c \
    /opt/csip/lib/libcurl.a -L/opt/csip/lib -Wl,-rpath,/opt/csip/lib -Wl,--wrap=gnutls_record_recv -Wl,--wrap=gnutls_handshake -lgnutls -lnettle -lcrypto -o csip-helper && \
    mkdir -p /runtime/lib && cp -L /opt/csip/lib/libgnutls.so.30 /runtime/lib/ && \
    cp csip-helper /opt/csip/*-LICENSE /runtime/

FROM base AS runtime
COPY --from=build /runtime/ /opt/csip/
RUN /opt/csip/csip-helper </dev/null >/dev/null
