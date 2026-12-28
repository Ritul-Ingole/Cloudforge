# AWS bootstrap root (CF-082)

This root defines the one-time bootstrap resources of the AWS sandbox path (AWS_ARCHITECTURE section 3) and the
IAM roles of section 5. In CF-082 it is only validated, never applied. Applying it is CF-086, which needs an
approval record.

## What it creates

S3 state and artifacts buckets, the ECR repository `cloudforge-env`, the CodeBuild project `cloudforge-builder`,
a VPC `10.42.0.0/16` with two subnets and no NAT, the ECS cluster `cloudforge-sandbox`, three IAM roles
(`cloudforge-provisioner`, `cloudforge-ecs-execution`, `cloudforge-codebuild`), and a monthly USD 25 budget.
Credits and refunds are not subtracted from the budget's spending.

## Checks that need no AWS access

`pnpm tf:check` runs `fmt -check`, `init -backend=false` and `validate` on this root. It uses a scratch copy and
does not read AWS credentials. Unit tests in `test/aws-policies.test.ts` check the IAM templates.

## Steps for CF-086 (owner-run, with an approval record)

Commands are written for the owner to run. Nothing in this repository runs them.

1. Set short-lived administrator credentials for the sandbox account in the owner's own shell. Never store them in
   this repository.
2. `terraform init`, then `terraform plan -var-file=<uncommitted tfvars>`, review, then `terraform apply`. The
   first apply uses the local backend and creates the state bucket.
3. Rename `backend.tf.disabled` to `backend.tf`. Create an uncommitted `backend.hcl` with `bucket` and `region`,
   then run `terraform init -migrate-state -backend-config=backend.hcl`.

`*.tfvars` and `backend.hcl` are git-ignored.

## Teardown

Destroying the bootstrap removes the state bucket with it. Run only with an approval record, after the sandbox
inventory shows nothing left.
