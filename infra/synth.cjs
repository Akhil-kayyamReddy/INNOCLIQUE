// Offline synthesis for the Express/PostgreSQL edition. No context lookups or deployment.
const cdk = require('aws-cdk-lib');
const { aws_ecs: ecs, aws_s3: s3, aws_kms: kms, aws_iam: iam, aws_logs: logs, aws_cloudwatch: cw } = cdk;
const app = new cdk.App({ outdir: 'cdk.out', analyticsReporting: false });
const stack = new cdk.Stack(app, 'InnocliqueInterview', { env: { region: 'ap-south-1' } });
const input = (id, options = {}) => new cdk.CfnParameter(stack, id, { type:'String', ...options });
const subnets = input('PrivateSubnets', {type:'List<AWS::EC2::Subnet::Id>'}).valueAsList;
const securityGroup = input('TaskSecurityGroup', {type:'AWS::EC2::SecurityGroup::Id'}).valueAsString;
const target = input('HttpsListenerIpTargetGroupArn').valueAsString;
const image = input('EcrImage', {allowedPattern:'.+@sha256:[a-f0-9]{64}'}).valueAsString;
const baseUrl = input('PublicOrigin', {allowedPattern:'https://[^/ ]+'}).valueAsString;
const sender = input('SesSenderEmail').valueAsString;
const identity = input('VerifiedSesIdentityArn').valueAsString;
const secret = input('RuntimeSecretArn', {noEcho:true,allowedPattern:'arn:aws:secretsmanager:ap-south-1:[0-9]{12}:secret:.+'}).valueAsString;
const transcription = input('EnablePaidCaptions',{default:'false',allowedValues:['false','true']}).valueAsString;
const key = new kms.Key(stack,'MediaKey',{enableKeyRotation:true,removalPolicy:cdk.RemovalPolicy.RETAIN});
const media = new s3.Bucket(stack,'PrivateMedia',{
  blockPublicAccess:s3.BlockPublicAccess.BLOCK_ALL, encryption:s3.BucketEncryption.KMS, encryptionKey:key,
  enforceSSL:true, versioned:true, removalPolicy:cdk.RemovalPolicy.RETAIN,
  lifecycleRules:[{abortIncompleteMultipartUploadAfter:cdk.Duration.days(7),noncurrentVersionExpiration:cdk.Duration.days(7)}]
});
const feedback = new cdk.aws_sns.Topic(stack,'EmailFeedback',{enforceSSL:true});
feedback.addToResourcePolicy(new iam.PolicyStatement({
  principals:[new iam.ServicePrincipal('ses.amazonaws.com')],actions:['sns:Publish'],resources:[feedback.topicArn],
  conditions:{StringEquals:{'AWS:SourceAccount':stack.account},ArnEquals:{'AWS:SourceArn':identity}}
}));
const failedMail = new cdk.aws_sqs.Queue(stack,'FailedFeedback',{enforceSSL:true,retentionPeriod:cdk.Duration.days(14)});
const feedbackQueue = new cdk.aws_sqs.Queue(stack,'EmailFeedbackQueue',{
  enforceSSL:true,visibilityTimeout:cdk.Duration.minutes(2),deadLetterQueue:{queue:failedMail,maxReceiveCount:5}
});
feedback.addSubscription(new cdk.aws_sns_subscriptions.SqsSubscription(feedbackQueue,{rawMessageDelivery:true}));
new cdk.CfnOutput(stack,'SesNotificationTopicArn',{value:feedback.topicArn});
new cw.Alarm(stack,'FailedEmailFeedback',{metric:failedMail.metricApproximateNumberOfMessagesVisible(),
  threshold:1,evaluationPeriods:1,comparisonOperator:cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD});
const cluster = new ecs.CfnCluster(stack,'Cluster');
const principal = new iam.ServicePrincipal('ecs-tasks.amazonaws.com');
const execution = new iam.Role(stack,'Execution',{assumedBy:principal,
  managedPolicies:[iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy')]});
execution.addToPolicy(new iam.PolicyStatement({actions:['secretsmanager:GetSecretValue'],resources:[secret]}));
const runtime = new iam.Role(stack,'Application',{assumedBy:principal});
media.grantReadWrite(runtime);
const workerRole = new iam.Role(stack,'WorkerRole',{assumedBy:principal});
media.grantReadWrite(workerRole);
workerRole.addToPolicy(new iam.PolicyStatement({actions:['ses:SendEmail'],resources:[identity]}));
feedbackQueue.grantConsumeMessages(workerRole);
runtime.addToPolicy(new iam.PolicyStatement({actions:['ses:SendEmail'],resources:[identity]}));
const logGroup = new logs.LogGroup(stack,'ApplicationLog',{retention:logs.RetentionDays.ONE_MONTH});
for (const name of ['web','worker']) {
  const web = name === 'web';
  const values = { NODE_ENV:'production', AWS_REGION:'ap-south-1', APP_BASE_URL:baseUrl,
    WORKER_INLINE:'false', TRUST_PROXY:'1', S3_BUCKET:media.bucketName, S3_KMS_KEY_ID:key.keyArn,
    SES_FROM_EMAIL:sender, VIDEOSDK_TRANSCRIPTION:transcription };
  if (!web) values.SES_FEEDBACK_QUEUE_URL = feedbackQueue.queueUrl;
  const task = new ecs.CfnTaskDefinition(stack,name+'Task',{
    cpu:'512',memory:'1024',networkMode:'awsvpc',requiresCompatibilities:['FARGATE'],
    executionRoleArn:execution.roleArn,taskRoleArn:web ? runtime.roleArn : workerRole.roleArn,
    containerDefinitions:[{ name, image, essential:true, command:['node',web?'src/server.js':'src/worker.js'],
      portMappings:web?[{containerPort:3000}]:undefined,
      environment:Object.entries(values).map(([name,value])=>({name,value})),
      secrets:['DATABASE_URL','JWT_SECRET','APP_ENCRYPTION_KEY','VIDEOSDK_API_KEY','VIDEOSDK_SECRET','ANTHROPIC_API_KEY']
        .map(name=>({name,valueFrom:secret+':'+name+'::'})),
      logConfiguration:{logDriver:'awslogs',options:{'awslogs-group':logGroup.logGroupName,
        'awslogs-region':'ap-south-1','awslogs-stream-prefix':name}}
    }]
  });
  const service = new ecs.CfnService(stack,name+'Service',{
    cluster:cluster.ref, taskDefinition:task.ref, launchType:'FARGATE', desiredCount:1,
    deploymentConfiguration:{deploymentCircuitBreaker:{enable:true,rollback:true}},
    loadBalancers:web?[{containerName:name,containerPort:3000,targetGroupArn:target}]:undefined,
    networkConfiguration:{awsvpcConfiguration:{assignPublicIp:'DISABLED',subnets,securityGroups:[securityGroup]}}
  });
  service.node.addDependency(execution, runtime);
  new cw.Alarm(stack,name+'CpuAlarm',{threshold:85,evaluationPeriods:3,
    metric:new cw.Metric({namespace:'AWS/ECS',metricName:'CPUUtilization',
      dimensionsMap:{ClusterName:cluster.ref,ServiceName:service.attrName},statistic:'Average'})});
}
new cdk.CfnOutput(stack,'MediaBucketName',{value:media.bucketName});
const template = app.synth().getStackArtifact(stack.artifactId).template;
const resources = Object.values(template.Resources);
const count = type => resources.filter(r=>r.Type===type).length;
const assert = require('node:assert/strict');
assert.equal(count('AWS::ECS::Service'),2);
assert.equal(count('AWS::CloudWatch::Alarm'),3);
assert.equal(count('AWS::SQS::Queue'),2);
assert.equal(count('AWS::SNS::Topic'),1);
assert.ok(resources.some(r => r.Type === 'AWS::SNS::Subscription' && r.Properties.Protocol === 'sqs' && r.Properties.RawMessageDelivery));
const tasks = resources.filter(r => r.Type === 'AWS::ECS::TaskDefinition');
assert.equal(tasks.length,2);
for (const task of tasks) {
  const container = task.Properties.ContainerDefinitions[0];
  assert.equal(container.Environment.some(e => e.Name === 'SES_FEEDBACK_QUEUE_URL'), container.Name === 'worker');
}
assert.equal(count('AWS::KMS::Key'),1);
for (const r of resources.filter(r=>r.Type==='AWS::ECS::Service'))
  assert.equal(r.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp,'DISABLED');
assert.ok(!JSON.stringify(template).includes('MIGRATION_DATABASE_URL'));
console.log('Offline synthesis passed:',resources.length,'resources');
