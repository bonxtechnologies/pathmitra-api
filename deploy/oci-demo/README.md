# Oracle Cloud Always Free — Path Mitra API demo

Client APKs need a public API. This stack runs **Postgres + Redis + API** on one Always Free VM.

## 1. Create Free Tier account

1. Open https://signup.cloud.oracle.com/
2. Country **India**, email **bonxplatform@gmail.com**
3. Complete **hCaptcha** → **Verify my email** → open Gmail link
4. Finish address + **credit card** (verification only; Always Free is not charged if you stay in free shape)
5. Home region: prefer **India West (Mumbai)** or **India South (Hyderabad)** if offered; otherwise nearest Asia region

## 2. Create Always Free VM

Console → **Compute → Instances → Create instance**

| Setting | Value |
|---------|--------|
| Name | `pathmitra-api-demo` |
| Image | Canonical Ubuntu 22.04 |
| Shape | **VM.Standard.A1.Flex** (Ampere) 1 OCPU / 6 GB — Always Free, or **VM.Standard.E2.1.Micro** if A1 capacity is out |
| Networking | Public subnet, assign public IPv4 |
| SSH key | Upload your public key (`~/.ssh/id_ed25519.pub` or create one) |

**VCN Security List / NSG ingress:** TCP **22**, **4000** from `0.0.0.0/0` (demo only).

## 3. Deploy on the VM

```bash
ssh ubuntu@<PUBLIC_IP>

sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2 git
sudo usermod -aG docker ubuntu
# re-login once so docker works without sudo

git clone <your-pathmitra-api-repo> pathmitra-api
cd pathmitra-api
cp .env.oci-demo.example .env.oci-demo
# edit PUBLIC_API_URL=http://<PUBLIC_IP>:4000 and JWT_SECRET / POSTGRES_PASSWORD

docker compose -f docker-compose.oci-demo.yml --env-file .env.oci-demo up -d --build
docker compose -f docker-compose.oci-demo.yml exec api npx prisma migrate deploy
docker compose -f docker-compose.oci-demo.yml exec -e NODE_ENV=development api node prisma/seed.js

curl http://127.0.0.1:4000/health
curl http://<PUBLIC_IP>:4000/health
```

## 4. Point both APKs at this API

Rebuild passenger + partner with:

```
EXPO_PUBLIC_API_URL=http://<PUBLIC_IP>:4000
```

Demo login: any phone, OTP **123456** (`OTP_DEV_MODE=true`). Seed admin: `9999999999`.

## Notes

- Free Ampere capacity is often “out of host capacity” in busy regions — retry later or use Micro shape.
- HTTP (not HTTPS) is fine for a short client demo; Android cleartext must be allowed in the app build if not already.
- Do not use `NODE_ENV=production` for this demo unless SMS, S3, and HTTPS are configured (see `src/config/validateEnv.js`).
