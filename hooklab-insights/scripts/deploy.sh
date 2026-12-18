#!/usr/bin/env bash
# Deploys HookLab Insights. HookLab must already be deployed (we read its Cognito pool and log groups).
set -euo pipefail
export AWS_REGION=us-east-1
cd "$(dirname "$0")/.."
out() { aws cloudformation describe-stacks --stack-name HookLab --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
export HL_POOL_ID=$(out UserPoolId) HL_CLIENT_ID=$(out UserPoolClientId) HL_CAPTURE_LOGS=$(out CaptureLogsName) \
       HL_API_LOGS=$(out ApiLogsName) HL_ACCESS_LOGS=$(out ApiAccessLogsName) HL_PRESIGNUP_LOGS=$(out PreSignUpLogsName)
ACCT=$(aws sts get-caller-identity --query Account --output text)
if ! aws cloudformation describe-stacks --stack-name CDKToolkit-hlinsights >/dev/null 2>&1; then
  npx cdk bootstrap "aws://$ACCT/us-east-1" --qualifier hlinsights --toolkit-stack-name CDKToolkit-hlinsights --tags project=hooklab-insights
fi
bash scripts/build-agent.sh
npx cdk deploy --all --require-approval never
node scripts/publish-knowledge.mjs
