#!/usr/bin/env bash
# Pause, resume, inspect, or cleanly tear down the Logstalgia CloudFront Kinesis forwarder.
# NEVER touches CloudFront distributions, real-time log configs, or either Kinesis stream.
#
# Usage:
#   ./deploy/aws/lambda-forwarder/pause-forwarder.sh           # pause mirroring (--no-enabled)
#   ./deploy/aws/lambda-forwarder/pause-forwarder.sh --resume  # resume mirroring (--enabled)
#   ./deploy/aws/lambda-forwarder/pause-forwarder.sh --status  # inspect current ESM + Lambda state
#   ./deploy/aws/lambda-forwarder/pause-forwarder.sh --delete  # full teardown of ESM, Lambda, IAM role, log group

set -euo pipefail

ACTION="pause"
AWS_REGION="${AWS_REGION:-us-east-1}"
FUNCTION_NAME="${FUNCTION_NAME:-logstalgia-cloudfront-forwarder}"
ROLE_NAME="${ROLE_NAME:-LogstalgiaKinesisForwarderRole}"
POLICY_NAME="${POLICY_NAME:-LogstalgiaKinesisForwarderPolicy}"
SOURCE_STREAM_NAME="${SOURCE_STREAM_NAME:-afterburner-cloudfront-rt-logs}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --pause)
      ACTION="pause"
      shift 1
      ;;
    --resume)
      ACTION="resume"
      shift 1
      ;;
    --status)
      ACTION="status"
      shift 1
      ;;
    --delete)
      ACTION="delete"
      shift 1
      ;;
    --region)
      AWS_REGION="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: pause-forwarder.sh [--pause|--resume|--status|--delete] [--region REGION]"
      exit 0
      ;;
    *)
      echo "ERROR: Unknown argument '$1'" >&2
      exit 1
      ;;
  esac
done

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
SOURCE_STREAM_ARN="arn:aws:kinesis:${AWS_REGION}:${ACCOUNT_ID}:stream/${SOURCE_STREAM_NAME}"

ESM_UUID="$(aws lambda list-event-source-mappings \
  --region "${AWS_REGION}" \
  --function-name "${FUNCTION_NAME}" \
  --event-source-arn "${SOURCE_STREAM_ARN}" \
  --query "EventSourceMappings[0].UUID" --output text 2>/dev/null || echo "None")"

case "${ACTION}" in
  status)
    echo "Function: ${FUNCTION_NAME} (${AWS_REGION})"
    if [[ -n "${ESM_UUID}" && "${ESM_UUID}" != "None" ]]; then
      aws lambda get-event-source-mapping --region "${AWS_REGION}" --uuid "${ESM_UUID}" \
        --query "{UUID:UUID,State:State,BatchSize:BatchSize,LastProcessingResult:LastProcessingResult}" --output table
    else
      echo "No Event Source Mapping found for ${FUNCTION_NAME} -> ${SOURCE_STREAM_ARN}."
    fi
    ;;
  pause)
    if [[ -z "${ESM_UUID}" || "${ESM_UUID}" == "None" ]]; then
      echo "No Event Source Mapping found to pause."
      exit 0
    fi
    aws lambda update-event-source-mapping --region "${AWS_REGION}" --uuid "${ESM_UUID}" --no-enabled \
      --query "{UUID:UUID,State:State}" --output table
    echo "Forwarder paused cleanly (Event Source Mapping ${ESM_UUID} disabled)."
    ;;
  resume)
    if [[ -z "${ESM_UUID}" || "${ESM_UUID}" == "None" ]]; then
      echo "ERROR: No Event Source Mapping found. Run deploy-forwarder.sh --apply first." >&2
      exit 1
    fi
    aws lambda update-event-source-mapping --region "${AWS_REGION}" --uuid "${ESM_UUID}" --enabled \
      --query "{UUID:UUID,State:State}" --output table
    echo "Forwarder resumed (Event Source Mapping ${ESM_UUID} enabled)."
    ;;
  delete)
    echo "==> Tearing down ${FUNCTION_NAME} (leaving both Kinesis streams and CloudFront untouched)"
    if [[ -n "${ESM_UUID}" && "${ESM_UUID}" != "None" ]]; then
      aws lambda delete-event-source-mapping --region "${AWS_REGION}" --uuid "${ESM_UUID}" >/dev/null
      echo "    Deleted Event Source Mapping: ${ESM_UUID}"
    fi
    if aws lambda get-function --region "${AWS_REGION}" --function-name "${FUNCTION_NAME}" >/dev/null 2>&1; then
      aws lambda delete-function --region "${AWS_REGION}" --function-name "${FUNCTION_NAME}" >/dev/null
      echo "    Deleted Lambda function: ${FUNCTION_NAME}"
    fi
    aws iam delete-role-policy --role-name "${ROLE_NAME}" --policy-name "${POLICY_NAME}" 2>/dev/null || true
    if aws iam get-role --role-name "${ROLE_NAME}" >/dev/null 2>&1; then
      aws iam delete-role --role-name "${ROLE_NAME}" >/dev/null
      echo "    Deleted IAM role: ${ROLE_NAME}"
    fi
    aws logs delete-log-group --region "${AWS_REGION}" --log-group-name "/aws/lambda/${FUNCTION_NAME}" 2>/dev/null || true
    echo "    Deleted CloudWatch Log Group: /aws/lambda/${FUNCTION_NAME}"
    echo "Teardown complete."
    ;;
esac
