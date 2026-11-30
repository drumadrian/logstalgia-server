#!/usr/bin/env bash
# Parameterized AWS CLI provisioning template for standalone logstalgia-server EC2 deployment.
#
# SAFETY DEFAULT: Runs in DRY-RUN mode unless `--apply` is explicitly passed.
# NEVER hardcodes personal /32 IP addresses, emails, or AWS secrets.
#
# Example (Dry-Run preview):
#   ./deploy/aws/provision-ec2-template.sh \
#     --admin-ssh-cidr 203.0.113.10/32 \
#     --hosted-zone-id Z0123456789ABCDEF \
#     --key-name logstalgia-server-ec2-key \
#     --certbot-email ops@example.com
#
# Example (Live provisioning — requires explicit approval):
#   ./deploy/aws/provision-ec2-template.sh --apply \
#     --admin-ssh-cidr 203.0.113.10/32 \
#     --hosted-zone-id Z0123456789ABCDEF \
#     --key-name logstalgia-server-ec2-key \
#     --certbot-email ops@example.com

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

APPLY=false
AWS_REGION="${AWS_REGION:-us-east-1}"
INSTANCE_TYPE="${INSTANCE_TYPE:-c7i.xlarge}"
TARGET_HOSTNAME="${TARGET_HOSTNAME:-logstalgia.adriandrummond.com}"
STREAM_NAME="${STREAM_NAME:-logstalgia}"
STREAM_ARN="${STREAM_ARN:-}"
ADMIN_SSH_CIDR="${ADMIN_SSH_CIDR:-}"
ROUTE53_HOSTED_ZONE_ID="${ROUTE53_HOSTED_ZONE_ID:-}"
KEY_NAME="${KEY_NAME:-}"
CREATE_KEY_PAIR=false
CERTBOT_EMAIL="${CERTBOT_EMAIL:-}"
AMI_ID="${AMI_ID:-}"
EBS_VOLUME_GB="${EBS_VOLUME_GB:-30}"
VPC_ID="${VPC_ID:-}"

ROLE_NAME="${ROLE_NAME:-logstalgia-server-ec2-role}"
INSTANCE_PROFILE_NAME="${INSTANCE_PROFILE_NAME:-logstalgia-server-ec2-profile}"
POLICY_NAME="${POLICY_NAME:-logstalgia-kinesis-read-only}"
SG_NAME="${SG_NAME:-logstalgia-server-sg}"

usage() {
  cat <<'EOF'
Usage: provision-ec2-template.sh [OPTIONS]

Required parameters (via CLI flag or environment variable):
  --admin-ssh-cidr CIDR       Single-host /32 CIDR allowed on TCP 22 (env: ADMIN_SSH_CIDR)
  --hosted-zone-id ZONE_ID    Route 53 Hosted Zone ID for additive A record (env: ROUTE53_HOSTED_ZONE_ID)
  --key-name NAME             EC2 SSH Key Pair name in AWS_REGION (env: KEY_NAME)
  --certbot-email EMAIL       Email for Let's Encrypt Certbot notice (env: CERTBOT_EMAIL)

Optional parameters:
  --apply                     Execute live AWS CLI mutations (default: dry-run preview only)
  --region REGION             AWS region (default: us-east-1)
  --instance-type TYPE        EC2 instance type (default: c7i.xlarge)
  --hostname FQDN             Public hostname (default: logstalgia.adriandrummond.com)
  --stream-name NAME          Kinesis stream name (default: logstalgia)
  --stream-arn ARN            Explicit Kinesis stream ARN (default: auto-resolved via STS/Kinesis)
  --ami-id AMI                Ubuntu 24.04 LTS AMI ID (default: latest Canonical Noble gp3 AMI)
  --ebs-gb GB                 Root gp3 EBS size in GiB (default: 30)
  --vpc-id VPC_ID             Target VPC ID (default: region default VPC)
  --create-key-pair           Create a dedicated ed25519 key pair locally at ~/.ssh/<key-name>.pem
  -h, --help                  Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --apply)
      APPLY=true
      shift 1
      ;;
    --region)
      AWS_REGION="$2"
      shift 2
      ;;
    --instance-type)
      INSTANCE_TYPE="$2"
      shift 2
      ;;
    --hostname)
      TARGET_HOSTNAME="$2"
      shift 2
      ;;
    --stream-name)
      STREAM_NAME="$2"
      shift 2
      ;;
    --stream-arn)
      STREAM_ARN="$2"
      shift 2
      ;;
    --admin-ssh-cidr)
      ADMIN_SSH_CIDR="$2"
      shift 2
      ;;
    --hosted-zone-id)
      ROUTE53_HOSTED_ZONE_ID="$2"
      shift 2
      ;;
    --key-name)
      KEY_NAME="$2"
      shift 2
      ;;
    --create-key-pair)
      CREATE_KEY_PAIR=true
      shift 1
      ;;
    --certbot-email)
      CERTBOT_EMAIL="$2"
      shift 2
      ;;
    --ami-id)
      AMI_ID="$2"
      shift 2
      ;;
    --ebs-gb)
      EBS_VOLUME_GB="$2"
      shift 2
      ;;
    --vpc-id)
      VPC_ID="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

# Validate required arguments
MISSING=()
[[ -z "${ADMIN_SSH_CIDR}" ]] && MISSING+=("--admin-ssh-cidr / ADMIN_SSH_CIDR")
[[ -z "${ROUTE53_HOSTED_ZONE_ID}" ]] && MISSING+=("--hosted-zone-id / ROUTE53_HOSTED_ZONE_ID")
[[ -z "${KEY_NAME}" ]] && MISSING+=("--key-name / KEY_NAME")
[[ -z "${CERTBOT_EMAIL}" ]] && MISSING+=("--certbot-email / CERTBOT_EMAIL")

if [[ ${#MISSING[@]} -gt 0 ]]; then
  echo "ERROR: Missing required parameters:" >&2
  for item in "${MISSING[@]}"; do
    echo "  - ${item}" >&2
  done
  echo "" >&2
  usage >&2
  exit 1
fi

if [[ "${ADMIN_SSH_CIDR}" == "0.0.0.0/0" || "${ADMIN_SSH_CIDR}" == "::/0" ]]; then
  echo "ERROR: Refusing to open SSH port 22 to the entire internet (${ADMIN_SSH_CIDR}). Supply a /32 admin CIDR." >&2
  exit 1
fi

if [[ ! "${ADMIN_SSH_CIDR}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}/32$ ]]; then
  echo "ERROR: --admin-ssh-cidr must be an IPv4 /32 CIDR (got '${ADMIN_SSH_CIDR}')." >&2
  exit 1
fi

if [[ "${TARGET_HOSTNAME}" != *.* ]]; then
  echo "ERROR: --hostname must be a fully qualified domain name (got '${TARGET_HOSTNAME}')." >&2
  exit 1
fi

# Resolve latest Ubuntu 24.04 LTS AMI (x86_64 or arm64 depending on instance family)
AMI_ARCH="amd64"
if [[ "${INSTANCE_TYPE}" == c7g.* || "${INSTANCE_TYPE}" == c8g.* || "${INSTANCE_TYPE}" == m7g.* ]]; then
  AMI_ARCH="arm64"
fi

if [[ -z "${AMI_ID}" ]]; then
  AMI_ID="$(aws ec2 describe-images \
    --region "${AWS_REGION}" \
    --owners 099720109477 \
    --filters "Name=name,Values=ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-${AMI_ARCH}-server-*" "Name=state,Values=available" \
    --query "sort_by(Images, &CreationDate)[-1].ImageId" \
    --output text 2>/dev/null || echo "<AUTO_RESOLVE_UBUNTU_24_04_${AMI_ARCH}_AMI>")"
fi

if [[ -z "${STREAM_ARN}" ]]; then
  STREAM_ARN="$(aws kinesis describe-stream-summary \
    --region "${AWS_REGION}" \
    --stream-name "${STREAM_NAME}" \
    --query "StreamDescriptionSummary.StreamARN" \
    --output text 2>/dev/null || echo "arn:aws:kinesis:${AWS_REGION}:<ACCOUNT_ID>:stream/${STREAM_NAME}")"
fi

if [[ -z "${VPC_ID}" ]]; then
  VPC_ID="$(aws ec2 describe-vpcs \
    --region "${AWS_REGION}" \
    --filters "Name=is-default,Values=true" \
    --query "Vpcs[0].VpcId" \
    --output text 2>/dev/null || echo "<DEFAULT_VPC_ID>")"
fi

cat <<EOF
================================================================================
Logstalgia Server — Standalone AWS EC2 Provisioning Plan
================================================================================
Mode:                $([[ "${APPLY}" == "true" ]] && echo "LIVE APPLY (CREATES BILLABLE RESOURCES)" || echo "DRY-RUN PREVIEW ONLY (ZERO AWS CHANGES)")
AWS Region:          ${AWS_REGION}
Hostname:            ${TARGET_HOSTNAME}
Route 53 Zone ID:    ${ROUTE53_HOSTED_ZONE_ID}
Target Kinesis ARN:  ${STREAM_ARN}
EC2 Instance Type:   ${INSTANCE_TYPE} (${AMI_ARCH})
Ubuntu 24.04 AMI:    ${AMI_ID}
Root EBS Volume:     ${EBS_VOLUME_GB} GiB gp3 (encrypted, DeleteOnTermination=true)
Target VPC:          ${VPC_ID}
SSH Key Pair:        ${KEY_NAME} (create=${CREATE_KEY_PAIR})
Admin SSH CIDR:      ${ADMIN_SSH_CIDR} (TCP 22 strictly restricted)
Public Web Ports:    TCP 80, TCP 443 (TCP 3080 remains loopback-only)
IMDSv2 Policy:       HttpEndpoint=enabled, HttpTokens=required, HttpPutResponseHopLimit=1
IAM Role / Profile:  ${ROLE_NAME} / ${INSTANCE_PROFILE_NAME}
Security Group:      ${SG_NAME}
Certbot Email:       ${CERTBOT_EMAIL}
================================================================================
EOF

run_cmd() {
  if [[ "${APPLY}" == "true" ]]; then
    echo "+ $*"
    "$@"
  else
    echo "[DRY-RUN] $*"
  fi
}

# Build a temporary policy JSON strictly scoped to STREAM_ARN
POLICY_TMP="$(mktemp)"
trap 'rm -f "${POLICY_TMP}"' EXIT
cat >"${POLICY_TMP}" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "LogstalgiaKinesisReadOnly",
      "Effect": "Allow",
      "Action": [
        "kinesis:DescribeStream",
        "kinesis:DescribeStreamSummary",
        "kinesis:ListShards",
        "kinesis:GetShardIterator",
        "kinesis:GetRecords"
      ],
      "Resource": "${STREAM_ARN}"
    }
  ]
}
EOF

echo ""
echo "==> Step 1: Standalone IAM Role, Least-Privilege Inline Policy & Instance Profile"
run_cmd aws iam create-role \
  --role-name "${ROLE_NAME}" \
  --assume-role-policy-document "file://${SCRIPT_DIR}/iam-trust-ec2.json" \
  --description "Least-privilege Kinesis read-only role for standalone logstalgia-server EC2" \
  --tags Key=Project,Value=logstalgia-server Key=Course,Value=MA553

run_cmd aws iam put-role-policy \
  --role-name "${ROLE_NAME}" \
  --policy-name "${POLICY_NAME}" \
  --policy-document "file://${POLICY_TMP}"

run_cmd aws iam create-instance-profile \
  --instance-profile-name "${INSTANCE_PROFILE_NAME}"

run_cmd aws iam add-role-to-instance-profile \
  --instance-profile-name "${INSTANCE_PROFILE_NAME}" \
  --role-name "${ROLE_NAME}"

echo ""
echo "==> Step 2: Standalone EC2 Security Group (${SG_NAME})"
if [[ "${APPLY}" == "true" ]]; then
  SG_ID="$(aws ec2 create-security-group \
    --region "${AWS_REGION}" \
    --vpc-id "${VPC_ID}" \
    --group-name "${SG_NAME}" \
    --description "Standalone security group for logstalgia-server (SSH /32, HTTP 80, HTTPS 443)" \
    --tag-specifications "ResourceType=security-group,Tags=[{Key=Name,Value=${SG_NAME}},{Key=Project,Value=logstalgia-server},{Key=Course,Value=MA553}]" \
    --query "GroupId" --output text)"
  echo "    Created Security Group: ${SG_ID}"
else
  SG_ID="<CREATED_SG_ID>"
  echo "[DRY-RUN] aws ec2 create-security-group --region ${AWS_REGION} --vpc-id ${VPC_ID} --group-name ${SG_NAME} ..."
fi

SG_INGRESS_JSON="[{\"IpProtocol\":\"tcp\",\"FromPort\":22,\"ToPort\":22,\"IpRanges\":[{\"CidrIp\":\"${ADMIN_SSH_CIDR}\",\"Description\":\"Admin SSH restricted to single /32\"}]},{\"IpProtocol\":\"tcp\",\"FromPort\":80,\"ToPort\":80,\"IpRanges\":[{\"CidrIp\":\"0.0.0.0/0\",\"Description\":\"HTTP ACME and HTTPS redirect\"}],\"Ipv6Ranges\":[{\"CidrIpv6\":\"::/0\",\"Description\":\"HTTP IPv6\"}]},{\"IpProtocol\":\"tcp\",\"FromPort\":443,\"ToPort\":443,\"IpRanges\":[{\"CidrIp\":\"0.0.0.0/0\",\"Description\":\"HTTPS live stream\"}],\"Ipv6Ranges\":[{\"CidrIpv6\":\"::/0\",\"Description\":\"HTTPS IPv6\"}]}]"

run_cmd aws ec2 authorize-security-group-ingress \
  --region "${AWS_REGION}" --group-id "${SG_ID}" \
  --ip-permissions "${SG_INGRESS_JSON}"

if [[ "${CREATE_KEY_PAIR}" == "true" ]]; then
  echo ""
  echo "==> Step 2b: Create Dedicated ED25519 SSH Key Pair (${KEY_NAME})"
  KEY_FILE="${HOME}/.ssh/${KEY_NAME}.pem"
  if [[ "${APPLY}" == "true" ]]; then
    if [[ -e "${KEY_FILE}" ]]; then
      echo "ERROR: Local key file ${KEY_FILE} already exists; refusing to overwrite." >&2
      exit 1
    fi
    mkdir -p "${HOME}/.ssh"
    aws ec2 create-key-pair \
      --region "${AWS_REGION}" \
      --key-name "${KEY_NAME}" \
      --key-type ed25519 \
      --query "KeyMaterial" --output text >"${KEY_FILE}"
    chmod 600 "${KEY_FILE}"
    echo "    Saved private key to ${KEY_FILE} (mode 600)"
  else
    echo "[DRY-RUN] aws ec2 create-key-pair --region ${AWS_REGION} --key-name ${KEY_NAME} --key-type ed25519 > ${KEY_FILE} && chmod 600 ${KEY_FILE}"
  fi
fi

echo ""
echo "==> Step 3: Launch Standalone EC2 Instance (${INSTANCE_TYPE}, IMDSv2 Enforced, ${EBS_VOLUME_GB} GiB gp3)"
if [[ "${APPLY}" == "true" ]]; then
  # Wait briefly for IAM Instance Profile propagation before run-instances
  sleep 10
  INSTANCE_ID="$(aws ec2 run-instances \
    --region "${AWS_REGION}" \
    --image-id "${AMI_ID}" \
    --instance-type "${INSTANCE_TYPE}" \
    --key-name "${KEY_NAME}" \
    --security-group-ids "${SG_ID}" \
    --iam-instance-profile "Name=${INSTANCE_PROFILE_NAME}" \
    --metadata-options "HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=1" \
    --block-device-mappings "[{\"DeviceName\":\"/dev/sda1\",\"Ebs\":{\"VolumeSize\":${EBS_VOLUME_GB},\"VolumeType\":\"gp3\",\"Encrypted\":true,\"DeleteOnTermination\":true}}]" \
    --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${TARGET_HOSTNAME}},{Key=Project,Value=logstalgia-server},{Key=Course,Value=MA553}]" \
    --query "Instances[0].InstanceId" --output text)"
  echo "    Launched EC2 Instance: ${INSTANCE_ID}"
  aws ec2 wait instance-running --region "${AWS_REGION}" --instance-ids "${INSTANCE_ID}"
else
  INSTANCE_ID="<LAUNCHED_INSTANCE_ID>"
  echo "[DRY-RUN] aws ec2 run-instances --region ${AWS_REGION} --image-id ${AMI_ID} --instance-type ${INSTANCE_TYPE} --key-name ${KEY_NAME} --security-group-ids ${SG_ID} --iam-instance-profile Name=${INSTANCE_PROFILE_NAME} --metadata-options HttpEndpoint=enabled,HttpTokens=required,HttpPutResponseHopLimit=1 --block-device-mappings gp3/${EBS_VOLUME_GB}GiB/encrypted"
fi

echo ""
echo "==> Step 4: Allocate & Associate Dedicated Elastic IP"
if [[ "${APPLY}" == "true" ]]; then
  ALLOC_JSON="$(aws ec2 allocate-address \
    --region "${AWS_REGION}" --domain vpc \
    --tag-specifications "ResourceType=elastic-ip,Tags=[{Key=Name,Value=${TARGET_HOSTNAME}},{Key=Project,Value=logstalgia-server},{Key=Course,Value=MA553}]" \
    --output json)"
  EIP_ALLOC_ID="$(echo "${ALLOC_JSON}" | python3 -c "import sys,json; print(json.load(sys.stdin)['AllocationId'])")"
  EIP_PUBLIC_IP="$(echo "${ALLOC_JSON}" | python3 -c "import sys,json; print(json.load(sys.stdin)['PublicIp'])")"
  aws ec2 associate-address --region "${AWS_REGION}" --instance-id "${INSTANCE_ID}" --allocation-id "${EIP_ALLOC_ID}" >/dev/null
  echo "    Associated Elastic IP: ${EIP_PUBLIC_IP} (${EIP_ALLOC_ID})"
else
  EIP_PUBLIC_IP="<ALLOCATED_ELASTIC_IP>"
  echo "[DRY-RUN] aws ec2 allocate-address --region ${AWS_REGION} --domain vpc && aws ec2 associate-address --instance-id ${INSTANCE_ID} --allocation-id <ALLOC_ID>"
fi

echo ""
echo "==> Step 5: Additive Route 53 A Record (${TARGET_HOSTNAME} -> ${EIP_PUBLIC_IP}, Zero Impact on Other Records)"
CHANGE_BATCH="{\"Comment\":\"Additive A record for standalone logstalgia-server\",\"Changes\":[{\"Action\":\"UPSERT\",\"ResourceRecordSet\":{\"Name\":\"${TARGET_HOSTNAME}.\",\"Type\":\"A\",\"TTL\":300,\"ResourceRecords\":[{\"Value\":\"${EIP_PUBLIC_IP}\"}]}}]}"
run_cmd aws route53 change-resource-record-sets \
  --hosted-zone-id "${ROUTE53_HOSTED_ZONE_ID}" \
  --change-batch "${CHANGE_BATCH}"

echo ""
echo "==> Next Steps After DNS Propagation (verify with: dig +short ${TARGET_HOSTNAME})"
echo "    1. SSH in:     ssh -i ~/.ssh/${KEY_NAME}.pem ubuntu@${EIP_PUBLIC_IP}"
echo "    2. Install:    git clone https://github.com/drumadrian/logstalgia-server.git /tmp/logstalgia-src && sudo /tmp/logstalgia-src/deploy/systemd/logstalgia-install.sh"
echo "    3. Issue TLS:  sudo certbot certonly --webroot -w /var/www/certbot -d ${TARGET_HOSTNAME} --email ${CERTBOT_EMAIL} --agree-tos --non-interactive"
echo "    4. Enable TLS: sudo cp /opt/logstalgia-server/deploy/nginx/logstalgia.adriandrummond.com.conf /etc/nginx/sites-available/logstalgia.adriandrummond.com && sudo nginx -t && sudo systemctl reload nginx"
