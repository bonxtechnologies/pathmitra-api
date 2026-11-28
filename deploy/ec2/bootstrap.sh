#!/bin/bash
# EC2 first-boot setup for Amazon Linux 2023 (arm64 or x86_64).
# Called from the launch template user data with:
#   STACK_ENV=prod ARTIFACT_BUCKET=... DB_SECRET_ARN=... DB_HOST=... REDIS_HOST=... AWS_REGION=...
# and optionally APP_ROLE (api | realtime | worker | all), DB_POOL_HOST (RDS Proxy), DB_READ_HOST,
# CACHE_REDIS_HOST, ARCHIVE_BUCKET.
set -euo pipefail

: "${STACK_ENV:?}" "${ARTIFACT_BUCKET:?}" "${DB_SECRET_ARN:?}" "${DB_HOST:?}" "${REDIS_HOST:?}" "${AWS_REGION:?}"
APP_ROLE="${APP_ROLE:-all}"

dnf install -y jq tar gzip amazon-cloudwatch-agent
curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
dnf install -y nodejs
npm install -g pm2@5

id pathmitra >/dev/null 2>&1 || useradd --system --create-home --shell /sbin/nologin pathmitra
mkdir -p /opt/pathmitra/releases /var/log/pathmitra /etc/pathmitra
chown -R pathmitra:pathmitra /opt/pathmitra /var/log/pathmitra

cat > /etc/pathmitra/stack.env <<EOF
STACK_ENV=${STACK_ENV}
ARTIFACT_BUCKET=${ARTIFACT_BUCKET}
DB_SECRET_ARN=${DB_SECRET_ARN}
DB_HOST=${DB_HOST}
REDIS_HOST=${REDIS_HOST}
AWS_REGION=${AWS_REGION}
APP_ROLE=${APP_ROLE}
DB_POOL_HOST=${DB_POOL_HOST:-}
DB_READ_HOST=${DB_READ_HOST:-}
CACHE_REDIS_HOST=${CACHE_REDIS_HOST:-}
ARCHIVE_BUCKET=${ARCHIVE_BUCKET:-}
EOF
chmod 600 /etc/pathmitra/stack.env

# Deploy script is shipped inside every release; fetch the latest once to get started
aws s3 cp "s3://${ARTIFACT_BUCKET}/releases/latest.tgz" /tmp/latest.tgz --region "$AWS_REGION"
mkdir -p /tmp/pm-bootstrap && tar -xzf /tmp/latest.tgz -C /tmp/pm-bootstrap deploy/ec2/deploy.sh deploy/ec2/cloudwatch-agent.json
install -m 755 /tmp/pm-bootstrap/deploy/ec2/deploy.sh /usr/local/bin/pathmitra-deploy
cp /tmp/pm-bootstrap/deploy/ec2/cloudwatch-agent.json /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
sed -i "s/__STACK_ENV__/${STACK_ENV}/g" /opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json
/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -s \
  -c file:/opt/aws/amazon-cloudwatch-agent/etc/amazon-cloudwatch-agent.json

/usr/local/bin/pathmitra-deploy latest

# Start PM2 on boot as the service user
env PATH="$PATH:/usr/bin" pm2 startup systemd -u pathmitra --hp /home/pathmitra
sudo -u pathmitra pm2 save
