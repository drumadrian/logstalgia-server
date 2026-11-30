#!/usr/bin/env bash
# Idempotent AWS CLI deployment script for the zero-dependency Kinesis forwarder Lambda
# (`afterburner-cloudfront-rt-logs` -> `logstalgia`, us-east-1, arm64, 128 MB, Node.js 22.x).
#
# SAFETY DEFAULT: Runs in DRY-RUN mode unless `--apply` is explicitly passed.
# NEVER modifies CloudFront distributions, real-time log configs, or existing IAM roles.
#
# Usage:
#   ./deploy/aws/lambda-forwarder/deploy-forwarder.sh           # dry-run preview
#   ./deploy/aws/lambda-forwarder/deploy-forwarder.sh --apply   # create/update live resources

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

APPLY=false
AWS_REGION="${AWS_REGION:-us-east-1}"
FUNCTION_NAME="${FUNCTION_NAME:-logstalgia-cloudfront-forwarder}"
ROLE_NAME="${ROLE_NAME:-LogstalgiaKinesisForwarderRole}"
POLICY_NAME="${POLICY_NAME:-LogstalgiaKinesisForwarderPolicy}"
SOURCE_STREAM_NAME="${SOURCE_STREAM_NAME:-afterburner-cloudfront-rt-logs}"
TARGET_STREAM_NAME="${TARGET_STREAM_NAME:-logstalgia}"
LOG_RETENTION_DAYS="${LOG_RETENTION_DAYS:-7}"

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
    --function-name)
      FUNCTION_NAME="$2"
      shift 2
      ;;
    --source-stream)
      SOURCE_STREAM_NAME="$2"
      shift 2
      ;;
    --target-stream)
      TARGET_STREAM_NAME="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: deploy-forwarder.sh [--apply] [--region REGION] [--function-name NAME] [--source-stream NAME] [--target-stream NAME]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument '$1'" >&2
      exit 1
      ;;
  esac
done

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text 2>/dev/null || echo "<ACCOUNT_ID>")"
SOURCE_STREAM_ARN="arn:aws:kinesis:${AWS_REGION}:${ACCOUNT_ID}:stream/${SOURCE_STREAM_NAME}"
TARGET_STREAM_ARN="arn:aws:kinesis:${AWS_REGION}:${ACCOUNT_ID}:stream/${TARGET_STREAM_NAME}"
LOG_GROUP_NAME="/aws/lambda/${FUNCTION_NAME}"
ROLE_ARN="arn:aws:iam::${ACCOUNT_ID}:role/${ROLE_NAME}"

cat <<EOF
================================================================================
Logstalgia Server — CloudFront Kinesis Forwarder Lambda Deployment Plan
================================================================================
Mode:              $([[ "${APPLY}" == "true" ]] && echo "LIVE APPLY" || echo "DRY-RUN PREVIEW ONLY (ZERO AWS CHANGES)")
AWS Region:        ${AWS_REGION}
Lambda Function:   ${FUNCTION_NAME} (nodejs22.x, arm64, 128 MB, timeout 10s, non-VPC)
IAM Role:          ${ROLE_NAME} (${ROLE_ARN})
Source Stream:     ${SOURCE_STREAM_ARN} (read-only, StartingPosition=LATEST)
Target Stream:     ${TARGET_STREAM_ARN} (write-only PutRecords, raw byte-for-byte)
Event Source Map:  BatchSize=100, MaxBatchingWindow=0s, BisectOnError=true, MaxRetry=2, MaxAge=120s
CloudWatch Logs:   ${LOG_GROUP_NAME} (retention=${LOG_RETENTION_DAYS} days)
================================================================================
EOF

TMP_DIR="$(mktemp -d)"
ZIP_PATH="${TMP_DIR}/forwarder.zip"
POLICY_TMP="${TMP_DIR}/policy.json"
trap 'rm -rf "${TMP_DIR}"' EXIT

cat >"${POLICY_TMP}" <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ReadAfterburnerCloudFrontRealTimeLogsOnly",
      "Effect": "Allow",
      "Action": [
        "kinesis:DescribeStream",
        "kinesis:DescribeStreamSummary",
        "kinesis:GetRecords",
        "kinesis:GetShardIterator",
        "kinesis:ListShards"
      ],
      "Resource": "${SOURCE_STREAM_ARN}"
    },
    {
      "Sid": "WriteLogstalgiaStreamOnly",
      "Effect": "Allow",
      "Action": [
        "kinesis:PutRecord",
        "kinesis:PutRecords"
      ],
      "Resource": "${TARGET_STREAM_ARN}"
    },
    {
      "Sid": "WriteForwarderCloudWatchLogsOnly",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogGroup",
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": [
        "arn:aws:logs:${AWS_REGION}:${ACCOUNT_ID}:log-group:${LOG_GROUP_NAME}",
        "arn:aws:logs:${AWS_REGION}:${ACCOUNT_ID}:log-group:${LOG_GROUP_NAME}:*"
      ]
    }
  ]
}
EOF

# Build temporary zip archive in /tmp (never tracked in git)
python3 - "${SCRIPT_DIR}/index.mjs" "${ZIP_PATH}" <<'PY'
import sys, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.write(src, arcname="index.mjs")
PY

if [[ "${APPLY}" != "true" ]]; then
  echo "[DRY-RUN] Create/update IAM role ${ROLE_NAME} + inline least-privilege policy ${POLICY_NAME}"
  echo "[DRY-RUN] Create CloudWatch log group ${LOG_GROUP_NAME} with ${LOG_RETENTION_DAYS}-day retention"
  echo "[DRY-RUN] Create/update Lambda ${FUNCTION_NAME} from temporary ${ZIP_PATH} (nodejs22.x, arm64, 128 MB, 10s)"
  echo "[DRY-RUN] Create/update Kinesis Event Source Mapping (StartingPosition=LATEST, BatchSize=100, MaxBatchingWindow=0, BisectOnError=true, MaxRetry=2, MaxAge=120)"
  exit 0
fi

echo "==> [1/4] Creating/updating dedicated IAM role ${ROLE_NAME}"
ROLE_CREATED=false
if aws iam get-role --role-name "${ROLE_NAME}" >/dev/null 2>&1; then
  echo "    Role ${ROLE_NAME} already exists — updating inline policy"
else
  aws iam create-role \
    --role-name "${ROLE_NAME}" \
    --assume-role-policy-document "file://${SCRIPT_DIR}/iam-trust-lambda.json" \
    --description "Least-privilege Kinesis mirror role from afterburner-cloudfront-rt-logs to logstalgia" \
    --tags Key=Project,Value=logstalgia-server Key=Course,Value=MA553 >/dev/null
  ROLE_CREATED=true
  echo "    Created role ${ROLE_ARN}"
fi

aws iam put-role-policy \
  --role-name "${ROLE_NAME}" \
  --policy-name "${POLICY_NAME}" \
  --policy-document "file://${POLICY_TMP}"

if [[ "${ROLE_CREATED}" == "true" ]]; then
  echo "    Waiting 10s for IAM role propagation..."
  sleep 10
fi

echo "==> [2/4] Ensuring CloudWatch Log Group ${LOG_GROUP_NAME} (${LOG_RETENTION_DAYS}-day retention)"
aws logs create-log-group --region "${AWS_REGION}" --log-group-name "${LOG_GROUP_NAME}" 2>/dev/null || true
aws logs put-retention-policy --region "${AWS_REGION}" --log-group-name "${LOG_GROUP_NAME}" --retention-in-days "${LOG_RETENTION_DAYS}"

echo "==> [3/4] Creating/updating Lambda function ${FUNCTION_NAME}"
if aws lambda get-function --region "${AWS_REGION}" --function-name "${FUNCTION_NAME}" >/dev/null 2>&1; then
  aws lambda update-function-code \
    --region "${AWS_REGION}" \
    --function-name "${FUNCTION_NAME}" \
    --zip-file "fileb://${ZIP_PATH}" \
    --architectures arm64 >/dev/null
  aws lambda wait function-updated --region "${AWS_REGION}" --function-name "${FUNCTION_NAME}"
  aws lambda update-function-configuration \
    --region "${AWS_REGION}" \
    --function-name "${FUNCTION_NAME}" \
    --runtime nodejs22.x \
    --role "${ROLE_ARN}" \
    --handler index.handler \
    --memory-size 128 \
    --timeout 10 \
    --environment "Variables={TARGET_STREAM_NAME=${TARGET_STREAM_NAME}}" >/dev/null
  aws lambda wait function-updated --region "${AWS_REGION}" --function-name "${FUNCTION_NAME}"
else
  aws lambda create-function \
    --region "${AWS_REGION}" \
    --function-name "${FUNCTION_NAME}" \
    --runtime nodejs22.x \
    --architectures arm64 \
    --role "${ROLE_ARN}" \
    --handler index.handler \
    --memory-size 128 \
    --timeout 10 \
    --zip-file "fileb://${ZIP_PATH}" \
    --environment "Variables={TARGET_STREAM_NAME=${TARGET_STREAM_NAME}}" \
    --tags Project=logstalgia-server,Course=MA553 >/dev/null
  aws lambda wait function-active-v2 --region "${AWS_REGION}" --function-name "${FUNCTION_NAME}"
fi

LAMBDA_ARN="$(aws lambda get-function-configuration --region "${AWS_REGION}" --function-name "${FUNCTION_NAME}" --query FunctionArn --output text)"
echo "    Lambda ARN: ${LAMBDA_ARN}"

echo "==> [4/4] Creating/updating Kinesis Event Source Mapping (StartingPosition=LATEST)"
EXISTING_UUID="$(aws lambda list-event-source-mappings \
  --region "${AWS_REGION}" \
  --function-name "${FUNCTION_NAME}" \
  --event-source-arn "${SOURCE_STREAM_ARN}" \
  --query "EventSourceMappings[0].UUID" --output text)"

if [[ -n "${EXISTING_UUID}" && "${EXISTING_UUID}" != "None" ]]; then
  ESM_UUID="${EXISTING_UUID}"
  aws lambda update-event-source-mapping \
    --region "${AWS_REGION}" \
    --uuid "${ESM_UUID}" \
    --enabled \
    --batch-size 100 \
    --maximum-batching-window-in-seconds 0 \
    --bisect-batch-on-function-error \
    --maximum-retry-attempts 2 \
    --maximum-record-age-in-seconds 120 >/dev/null
  echo "    Updated Event Source Mapping UUID: ${ESM_UUID}"
else
  ESM_UUID="$(aws lambda create-event-source-mapping \
    --region "${AWS_REGION}" \
    --function-name "${FUNCTION_NAME}" \
    --event-source-arn "${SOURCE_STREAM_ARN}" \
    --starting-position LATEST \
    --batch-size 100 \
    --maximum-batching-window-in-seconds 0 \
    --bisect-batch-on-function-error \
    --maximum-retry-attempts 2 \
    --maximum-record-age-in-seconds 120 \
    --enabled \
    --query UUID --output text)"
  echo "    Created Event Source Mapping UUID: ${ESM_UUID}"
fi

echo "==> Waiting for Event Source Mapping (${ESM_UUID}) to reach Enabled state..."
for _ in $(seq 1 30); do
  STATE="$(aws lambda get-event-source-mapping --region "${AWS_REGION}" --uuid "${ESM_UUID}" --query State --output text)"
  if [[ "${STATE}" == "Enabled" ]]; then
    echo "    Event Source Mapping State: ${STATE}"
    break
  fi
  sleep 2
done

echo ""
echo "Deployment complete:"
echo "  Lambda ARN:               ${LAMBDA_ARN}"
echo "  Event Source Mapping UUID: ${ESM_UUID}"
echo "  Pause command:            ./deploy/aws/lambda-forwarder/pause-forwarder.sh"
echo "  Resume command:           ./deploy/aws/lambda-forwarder/pause-forwarder.sh --resume"
