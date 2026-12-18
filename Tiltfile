# -*- mode: Python -*-
# Local dev on a laptop cluster: MinIO (the bucket) + celld nodes running this
# Worker. Supported clusters: OrbStack, Docker Desktop, k3s.
#
#   just up                    # = tilt up
#   LOCAL_CLUSTER=k3s just up  # force the cluster type if the context name is unusual
#
# Edits under src/ are synced into the pods and redeployed with `celld deploy`;
# celld nodes pick up the new version in place, without a restart.

NAMESPACE = 'sqlite-in-a-celld'
IMAGE = 'sqlite-in-a-celld-dev'

config.define_string('cluster', usage='orbstack | docker | k3s (default: from the kube context)')
config.define_string('replicas', usage='number of celld nodes (default 1; 2+ gives the faster replicated ack)')
cfg = config.parse()

ctx = k8s_context()

def detect_cluster(ctx):
    forced = cfg.get('cluster', os.getenv('LOCAL_CLUSTER', ''))
    if forced:
        return forced
    if ctx == 'orbstack':
        return 'orbstack'
    if ctx == 'docker-desktop':
        return 'docker'
    if 'k3s' in ctx or 'k3d' in ctx or ctx == 'default':
        return 'k3s'
    return ''

cluster = detect_cluster(ctx)
if cluster not in ['orbstack', 'docker', 'k3s']:
    fail(('kube context %r is not one of orbstack, docker-desktop or k3s (k3s names its context ' +
          '"default"). Switch context, or set LOCAL_CLUSTER=orbstack|docker|k3s if it is one of them.') % ctx)

# Only ever talk to the local cluster we detected.
allow_k8s_contexts(ctx)
print('sqlite-in-a-celld: cluster=%s context=%s' % (cluster, ctx))

# ---------------------------------------------------------------- image

live = [
    sync('./src', '/app/src'),
    sync('./wrangler.jsonc', '/app/wrangler.jsonc'),
    run('/app/scripts/deploy.sh'),
]
deps = ['./src', './wrangler.jsonc', './package.json', './scripts/deploy.sh', './scripts/k8s-node.sh', './Dockerfile.dev']
build_args = {'CELLD_SOURCE': os.getenv('CELLD_SOURCE', 'image')}

registry = os.getenv('TILT_REGISTRY', '')
if cluster == 'k3s' and registry:
    # k3s pulling from a local registry (configure it in /etc/rancher/k3s/registries.yaml).
    default_registry(registry)
    docker_build(IMAGE, '.', dockerfile='Dockerfile.dev', build_args=build_args, only=deps, live_update=live)
elif cluster == 'k3s':
    # k3s uses its own containerd: build with the local Docker daemon, then
    # import the image into k3s. Override the import with K3S_IMPORT_CMD, e.g.
    # 'k3s ctr images import -' when you can run it without sudo.
    import_cmd = os.getenv('K3S_IMPORT_CMD', 'sudo k3s ctr images import -')
    custom_build(
        IMAGE,
        ('docker build --build-arg CELLD_SOURCE=%s -f Dockerfile.dev -t $EXPECTED_REF . && ' +
         'docker save $EXPECTED_REF | %s') % (build_args['CELLD_SOURCE'], import_cmd),
        deps=deps,
        disable_push=True,
        skips_local_docker=True,
        live_update=live,
    )
else:
    # OrbStack and Docker Desktop run k8s on the same Docker daemon, so the
    # built image is usable by the cluster without a push.
    docker_build(IMAGE, '.', dockerfile='Dockerfile.dev', build_args=build_args, only=deps, live_update=live)

# ---------------------------------------------------------------- manifests

k8s_yaml(['k8s/namespace.yaml', 'k8s/dev-credentials.yaml', 'k8s/minio.yaml'])

replicas = int(cfg.get('replicas', os.getenv('CELLD_REPLICAS', '1')))
celld_yaml = str(read_file('k8s/celld.yaml')).replace('replicas: 1', 'replicas: %d' % replicas, 1)
k8s_yaml(blob(celld_yaml))

k8s_resource(
    new_name='namespace',
    objects=['sqlite-in-a-celld:namespace', 'dev-credentials:secret', 'minio-data:persistentvolumeclaim'],
    labels=['infra'],
)
k8s_resource('minio', port_forwards=['9000:9000', '9001:9001'], resource_deps=['namespace'], labels=['infra'])
k8s_resource('minio-create-bucket', resource_deps=['minio'], labels=['infra'])
k8s_resource(
    'celld',
    port_forwards=['8080:8080'],
    resource_deps=['minio-create-bucket'],
    labels=['app'],
    links=[link('http://127.0.0.1:8080/health', 'health'), link('http://127.0.0.1:9001', 'MinIO console')],
)

# ---------------------------------------------------------------- tests

local_resource(
    'unit-tests',
    cmd='npm test --silent',
    deps=['./src', './test/engine.test.ts'],
    labels=['tests'],
)
local_resource(
    'integration-tests',
    cmd='just test-k8s',
    resource_deps=['celld'],
    auto_init=False,
    trigger_mode=TRIGGER_MODE_MANUAL,
    labels=['tests'],
)
