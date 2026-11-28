/**
 * PM2 process file for EC2.
 *
 * APP_ROLE (set per Auto Scaling group by infra/api-stack.yaml → deploy.sh):
 *   api      HTTP API, one process per vCPU (cluster)
 *   realtime Socket.IO, one process per vCPU (cluster; fan-out through the Redis adapter)
 *   worker   dispatch per zone, queues, outbox, maintenance, reconciliation — a single process
 *   all      everything in one group (small deploys)
 *
 * PM2_SPLIT=true (with APP_ROLE=all) runs an api cluster plus one worker on the same machine.
 */
const common = {
  script: 'src/server.js',
  cwd: process.env.PM2_CWD || '/opt/pathmitra/current',
  kill_timeout: 16000,
  listen_timeout: 10000,
  max_memory_restart: process.env.PM2_MAX_MEMORY || '700M',
  merge_logs: true,
  time: true,
};

const role = ['api', 'realtime', 'worker', 'all'].includes(process.env.APP_ROLE) ? process.env.APP_ROLE : 'all';
const split = process.env.PM2_SPLIT === 'true' && role === 'all';
const logs = (name) => ({ out_file: `/var/log/pathmitra/${name}.out.log`, error_file: `/var/log/pathmitra/${name}.err.log` });

function app(appRole, extra = {}) {
  const single = appRole === 'worker';
  return {
    ...common,
    name: 'pathmitra-api',
    exec_mode: single ? 'fork' : 'cluster',
    instances: single ? 1 : process.env.PM2_INSTANCES || 'max',
    env: { NODE_ENV: 'production', APP_ROLE: appRole },
    ...logs(appRole === 'all' ? 'api' : appRole),
    ...extra,
  };
}

module.exports = {
  apps: split
    ? [
        app('api'),
        app('worker', { name: 'pathmitra-worker', env: { NODE_ENV: 'production', APP_ROLE: 'worker', PORT: process.env.WORKER_PORT || '4001' } }),
      ]
    : [app(role)],
};
