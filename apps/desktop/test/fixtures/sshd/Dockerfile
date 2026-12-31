FROM alpine:3.23

RUN apk add --no-cache openssh-server-pam openssh-client-default openssh-keygen python3 \
    && ln -sf /usr/sbin/sshd.pam /usr/sbin/sshd \
    && rm -f /etc/ssh/ssh_host_*

COPY entrypoint.sh /opt/entrypoint.sh
COPY fixture.py /opt/fixture.py
RUN chmod 0755 /opt/entrypoint.sh && chmod 0644 /opt/fixture.py

ENTRYPOINT ["/opt/entrypoint.sh"]
