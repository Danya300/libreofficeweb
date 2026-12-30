#!/bin/sh
set -e

if [ -n "$KUBERNETES_SERVICE_HOST" ] && [ -n "$KUBERNETES_SERVICE_PORT" ] && [ -z "$KUBECONFIG" ]; then
  SA=/var/run/secrets/kubernetes.io/serviceaccount
  NS=$(cat "$SA/namespace" 2>/dev/null || echo default)
  cat > /tmp/kubeconfig <<EOF
apiVersion: v1
kind: Config
clusters:
- name: in-cluster
  cluster:
    server: https://${KUBERNETES_SERVICE_HOST}:${KUBERNETES_SERVICE_PORT}
    certificate-authority: ${SA}/ca.crt
contexts:
- name: in-cluster
  context:
    cluster: in-cluster
    user: in-cluster
    namespace: ${NS}
current-context: in-cluster
users:
- name: in-cluster
  user:
    tokenFile: ${SA}/token
EOF
  chmod 600 /tmp/kubeconfig
  export KUBECONFIG=/tmp/kubeconfig
fi

mkdir -p "${LO_DATA_DIR:-/app/data}"
exec "$@"
