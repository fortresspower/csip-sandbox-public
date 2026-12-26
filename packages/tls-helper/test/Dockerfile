ARG HELPER=csip-helper:test
FROM ${HELPER}
RUN apk add --no-cache openssl && printf damaged > /opt/damaged-helper && chmod 755 /opt/damaged-helper
USER node
WORKDIR /tmp
