import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import * as apigwIntegrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as apigwAuthorizers from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cwActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as path from 'path';

export interface AutomaxStackProps extends cdk.StackProps {
  domainName?: string;
  certificateArn?: string;
  /**
   * Email address subscribed to the ops-alert SNS topic (currently the
   * "no auth emails sent" alarm). If unset, the topic and alarm are still
   * created but nobody is notified -- set AUTOMAX_OPS_ALERT_EMAIL and redeploy,
   * then click the confirmation link SNS emails you.
   */
  opsAlertEmail?: string;
  /**
   * Staging frontend -- a second S3 bucket + CloudFront distribution serving
   * the same build output, so polish/UI changes can be tested on a safe URL
   * before they reach automax.ie. Deliberately frontend-only: it talks to the
   * SAME API/Cognito/DynamoDB as production (see httpApi's `allowOrigins:
   * ['*']` below), so it's free to stand up but isn't data-isolated -- actions
   * like placing or editing an ad still write real rows. If left unset, the
   * staging distribution is still created but serves only on its own
   * *.cloudfront.net domain (no custom domain/cert needed to start testing).
   */
  stagingDomainName?: string;
  stagingCertificateArn?: string;
}

/**
 * AutoMax (formerly a Base44 app) rebuilt on AWS.
 *
 * Replaces:
 *  - Base44 managed NoSQL DB       -> DynamoDB (5 tables, one per entity)
 *  - Base44 built-in auth          -> Cognito User Pool (+ a "role" custom attribute)
 *  - Base44 Deno backend functions -> 9 Lambda functions (Node 20), ported 1:1
 *  - Base44 hosting                -> S3 + CloudFront (frontend), S3 (ad photos)
 *  - Base44 secrets                -> Secrets Manager (Stripe/Twilio/Resend/NCR keys)
 */
export class AutomaxStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: AutomaxStackProps) {
    super(scope, id, props);

    // ----------------------------------------------------------------------
    // Secrets — imported by name, NOT created/managed here. Real values are
    // set once via `aws secretsmanager put-secret-value` (see backend/README.md)
    // and this stack never touches the secret's VALUE again.
    //
    // Why: a `secretObjectValue: { KEY: SecretValue.unsafePlainText(...) }`
    // block here would make CloudFormation reassert those literal values on
    // every single `cdk deploy` -- silently overwriting whatever real values
    // were set afterward via put-secret-value. This happened for real on
    // 2026-09-28: an unrelated pricing deploy reset STRIPE_SECRET_KEY back to
    // 'REPLACE_ME' and killed checkout for over a day before anyone noticed.
    // `fromSecretNameV2` only reads the secret's ARN (for IAM grants and the
    // Lambda env var below) -- it never writes to it, so this can't recur.
    //
    // Bootstrapping a brand-new environment: the secret must already exist
    // before the first `cdk deploy`, since this stack no longer creates it.
    // Create it once with placeholders, then fill in real values:
    //   aws secretsmanager create-secret --name automax/app-secrets \
    //     --secret-string '{"STRIPE_SECRET_KEY":"REPLACE_ME", ...}'
    const appSecrets = secretsmanager.Secret.fromSecretNameV2(
      this, 'AutomaxAppSecrets', 'automax/app-secrets'
    );

    // ----------------------------------------------------------------------
    // DynamoDB — one table per Base44 entity. PK = id (ULID/UUID generated on write).
    // GSIs mirror the fields the app actually queries by (see base44/entities/*.jsonc RLS).
    // ----------------------------------------------------------------------
    const userAdTable = new dynamodb.Table(this, 'UserAdTable', {
      tableName: 'Automax-UserAd',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });
    userAdTable.addGlobalSecondaryIndex({
      indexName: 'byOwner',
      partitionKey: { name: 'created_by_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });
    userAdTable.addGlobalSecondaryIndex({
      indexName: 'byStatusSubsection',
      partitionKey: { name: 'status', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'subsection', type: dynamodb.AttributeType.STRING },
    });

    const messageTable = new dynamodb.Table(this, 'MessageTable', {
      tableName: 'Automax-Message',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });
    messageTable.addGlobalSecondaryIndex({
      indexName: 'byOwner',
      partitionKey: { name: 'created_by_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });
    messageTable.addGlobalSecondaryIndex({
      indexName: 'bySeller',
      partitionKey: { name: 'seller_user_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });

    // Reviews of a Dealer (lambda/dealerReviews). One item per reviewer per dealer; the id is a hash of both.
    const reviewTable = new dynamodb.Table(this, 'DealerReviewTable', {
      tableName: 'Automax-DealerReview',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });
    reviewTable.addGlobalSecondaryIndex({
      indexName: 'byDealer',
      partitionKey: { name: 'dealer_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });
    reviewTable.addGlobalSecondaryIndex({
      indexName: 'byReviewer',
      partitionKey: { name: 'reviewer_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });

    // Daily visit / click totals for each Dealer's page (lambda/dealerStats): one item per dealer per day, expiring after ~13 months.
    const dealerStatTable = new dynamodb.Table(this, 'DealerStatTable', {
      tableName: 'Automax-DealerStat',
      partitionKey: { name: 'dealer_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'day', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
      timeToLiveAttribute: 'ttl',
    });

    // Saved searches with email alerts for new ads (lambda/searchAlerts, lambda/adSearchAlerts): one item per person per search target.
    const searchAlertTable = new dynamodb.Table(this, 'SearchAlertTable', {
      tableName: 'Automax-SearchAlert',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });
    searchAlertTable.addGlobalSecondaryIndex({
      indexName: 'byUser',
      partitionKey: { name: 'user_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });

    const reportAdTable = new dynamodb.Table(this, 'ReportAdTable', {
      tableName: 'Automax-ReportAd',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });
    reportAdTable.addGlobalSecondaryIndex({
      indexName: 'byOwner',
      partitionKey: { name: 'created_by_id', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });

    const verificationCodeTable = new dynamodb.Table(this, 'VerificationCodeTable', {
      tableName: 'Automax-VerificationCode',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      timeToLiveAttribute: 'ttl', // auto-expire old codes
    });
    verificationCodeTable.addGlobalSecondaryIndex({
      indexName: 'byTarget',
      partitionKey: { name: 'target', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });
    verificationCodeTable.addGlobalSecondaryIndex({
      indexName: 'byIp',
      partitionKey: { name: 'client_ip', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'created_date', type: dynamodb.AttributeType.STRING },
    });

    // Base44's "User" entity only stored the app-specific `role` field — everything
    // else (email, name, password) was handled by Base44's built-in auth. Cognito
    // now owns identity; this table just holds the app-specific profile extension.
    const userProfileTable = new dynamodb.Table(this, 'UserProfileTable', {
      tableName: 'Automax-UserProfile',
      partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING }, // Cognito sub
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });
    // Lets the Dealers Garage directory list every Dealer account straight from the profile table (a Query on
    // seller_type = 'dealer') instead of reading the whole table. Only the public card fields are copied into the index.
    userProfileTable.addGlobalSecondaryIndex({
      indexName: 'bySellerType',
      partitionKey: { name: 'seller_type', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['business_name', 'display_name', 'avatar_url', 'cover_url', 'county', 'area', 'trusted_dealer'],
    });

    // Records every Apple IAP transaction ID that has activated a listing.
    // verifyAppleTransaction does a conditional Put here (attribute_not_exists)
    // as an atomic claim before activating an ad -- without it, the same
    // StoreKit purchase could be replayed to activate multiple ads for free,
    // exactly the outcome the whole IAP integration exists to prevent.
    const applePurchaseTable = new dynamodb.Table(this, 'ApplePurchaseTable', {
      tableName: 'Automax-ApplePurchase',
      partitionKey: { name: 'transactionId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      pointInTimeRecovery: true,
    });

    // ----------------------------------------------------------------------
    // Cognito — replaces Base44's built-in auth
    // ----------------------------------------------------------------------
    // Branded HTML for the sign-up / password-reset code email. Cognito's
    // built-in default ("The verification code to your new account is {####}",
    // plain text, no branding) is itself a spam-filter trigger from a young
    // sending domain -- real users reported it landing in Junk (esp. Outlook/
    // live.com). Table layout + inline styles + no remote images = email-safe.
    // `{####}` is Cognito's code placeholder; this same template serves both
    // email verification and forgot-password code delivery.
    const verificationEmailBody = [
      '<!DOCTYPE html>',
      '<html lang="en"><body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;">',
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:24px 0;"><tr><td align="center">',
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;">',
      '<tr><td style="padding:28px 32px 4px;font-size:18px;font-weight:700;color:#0f172a;">AutoMax</td></tr>',
      '<tr><td style="padding:8px 32px 0;font-size:15px;line-height:1.5;color:#334155;">Enter this code to verify your email address:</td></tr>',
      '<tr><td style="padding:12px 32px;"><div style="font-size:32px;font-weight:700;letter-spacing:6px;color:#0f172a;background:#f4f4f5;border-radius:8px;padding:16px 0;text-align:center;">{####}</div></td></tr>',
      '<tr><td style="padding:0 32px 24px;font-size:13px;line-height:1.5;color:#64748b;">This code expires shortly. If you did not try to sign in or sign up at automax.ie, you can safely ignore this email.</td></tr>',
      '<tr><td style="padding:16px 32px 28px;border-top:1px solid #f1f5f9;font-size:12px;line-height:1.5;color:#94a3b8;">AutoMax &middot; automax.ie &middot; Ireland\'s vehicle marketplace</td></tr>',
      '</table></td></tr></table></body></html>',
    ].join('');

    const userPool = new cognito.UserPool(this, 'AutomaxUserPool', {
      userPoolName: 'automax-users',
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: {
        fullname: { required: false, mutable: true },
        phoneNumber: { required: false, mutable: true },
      },
      customAttributes: {
        role: new cognito.StringAttribute({ mutable: true }), // 'admin' | 'user'
      },
      passwordPolicy: {
        minLength: 8,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      // COGNITO_DEFAULT (the implicit default before this was added) is a
      // dev-only sender capped at ~50 emails/day shared across the whole
      // pool -- signup confirmation, password reset, everything. Discovered
      // live 2026-08-30: a real user's signup confirmation email silently
      // never arrived, leaving them stuck between "user already exists" on
      // re-signup and "user not confirmed" on login. automax.ie is verified
      // in SES (DKIM only, no MAIL FROM domain / SPF changes needed) --
      // requires SES production access to send to arbitrary real users, not
      // just SES-sandbox-verified addresses; see backend/README.md. A custom
      // SES MAIL FROM (bounce.automax.ie) was added 2026-09-10 for SPF
      // alignment -- managed in SES + Cloudflare DNS, not here.
      email: cognito.UserPoolEmail.withSES({
        fromEmail: 'accounts@automax.ie',
        fromName: 'AutoMax',
        sesVerifiedDomain: 'automax.ie',
      }),
      userVerification: {
        emailSubject: 'Your AutoMax verification code',
        emailBody: verificationEmailBody,
        emailStyle: cognito.VerificationEmailStyle.CODE,
        smsMessage: 'Your AutoMax verification code is {####}',
      },
    });

    // `UserPoolEmail.withSES()` above only sets the pool's EmailConfiguration
    // SourceArn. It does NOT create the SES *sending authorization policy* that
    // actually lets the Cognito service principal call ses:SendEmail on the
    // automax.ie identity -- Cognito adds that policy as a runtime side-effect
    // when the EmailConfiguration is first applied, so it lives only in SES,
    // is invisible to CloudFormation, and is never reconciled by `cdk deploy`.
    // On 2026-09-10 it went missing and every signup/reset email silently
    // stopped sending: Cognito swallowed the SES AccessDenied and still
    // returned success to the app, so nothing surfaced. Managing the policy
    // explicitly here means a deploy always puts it back.
    const sesIdentityArn = `arn:aws:ses:${this.region}:${this.account}:identity/automax.ie`;
    const cognitoSesSendPolicy = new cr.AwsCustomResource(this, 'CognitoSesSendPolicy', {
      resourceType: 'Custom::CognitoSesSendPolicy',
      onUpdate: {
        service: 'SES',
        action: 'putIdentityPolicy',
        parameters: {
          Identity: sesIdentityArn,
          PolicyName: 'AllowCognitoUserPoolSendEmail',
          Policy: JSON.stringify({
            Version: '2008-10-17',
            Statement: [
              {
                Sid: 'AllowCognitoUserPoolSendEmail',
                Effect: 'Allow',
                Principal: {
                  Service: ['email.cognito-idp.amazonaws.com', 'cognito-idp.amazonaws.com'],
                },
                Action: ['ses:SendEmail', 'ses:SendRawEmail'],
                Resource: sesIdentityArn,
                Condition: {
                  StringEquals: { 'aws:SourceAccount': this.account },
                  ArnLike: { 'aws:SourceArn': userPool.userPoolArn },
                },
              },
            ],
          }),
        },
        physicalResourceId: cr.PhysicalResourceId.of('AllowCognitoUserPoolSendEmail@automax.ie'),
      },
      onDelete: {
        service: 'SES',
        action: 'deleteIdentityPolicy',
        parameters: {
          Identity: sesIdentityArn,
          PolicyName: 'AllowCognitoUserPoolSendEmail',
        },
      },
      // ses:PutIdentityPolicy / DeleteIdentityPolicy don't support
      // resource-level scoping, so the bootstrap Lambda's own policy is broad;
      // the identity policy it writes (above) is tightly scoped to this pool.
      policy: cr.AwsCustomResourcePolicy.fromSdkCalls({
        resources: cr.AwsCustomResourcePolicy.ANY_RESOURCE,
      }),
      installLatestAwsSdk: false,
    });
    cognitoSesSendPolicy.node.addDependency(userPool);

    // ----------------------------------------------------------------------
    // Ops alerting -- "auth email delivery has silently died" detector
    // ----------------------------------------------------------------------
    // The 2026-09-10 outage (missing SES identity policy, above) produced no
    // error anywhere: Cognito returned success, SES simply never got the send,
    // and the only external symptom was SES's `Send` metric flatlining. This
    // alarm turns that symptom into a notification instead of a bug report.
    //
    // SES `Send` here counts *only* Cognito's signup-confirmation and
    // password-reset emails (contact-form / seller messages go through Resend,
    // not SES), so a genuinely quiet stretch on a young site can legitimately
    // be zero for a while -- hence the deliberately wide 72h window (widened
    // from 24h on 2026-09-12 after it paged on a normal quiet 24h stretch).
    // `treatMissingData: BREACHING` because SES publishes no datapoint at all
    // (not a zero) when nothing is sent. To detect faster, run an hourly SES
    // canary so `Send` is never legitimately zero (see backend/README.md).
    const opsAlertTopic = new sns.Topic(this, 'OpsAlertTopic', {
      topicName: 'automax-ops-alerts',
      displayName: 'AutoMax ops alerts',
    });
    if (props?.opsAlertEmail) {
      opsAlertTopic.addSubscription(new snsSubscriptions.EmailSubscription(props.opsAlertEmail));
    }

    const noAuthEmailAlarm = new cloudwatch.Alarm(this, 'NoAuthEmailSentAlarm', {
      alarmName: 'automax-no-auth-email-sent-72h',
      alarmDescription:
        'SES has sent no email for 72h. Cognito signup-confirmation and ' +
        'password-reset emails go through SES, so if this is firing, new users ' +
        'cannot confirm their accounts. Check the AllowCognitoUserPoolSendEmail ' +
        'policy on the automax.ie SES identity, and SES account sending status.',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/SES',
        metricName: 'Send',
        statistic: cloudwatch.Stats.SUM,
        period: cdk.Duration.hours(6),
      }),
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      threshold: 1,
      evaluationPeriods: 12, // 12 x 6h = 72h with zero sends -> ALARM
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    noAuthEmailAlarm.addAlarmAction(new cwActions.SnsAction(opsAlertTopic));
    noAuthEmailAlarm.addOkAction(new cwActions.SnsAction(opsAlertTopic));

    const userPoolClient = new cognito.UserPoolClient(this, 'AutomaxUserPoolClient', {
      userPool,
      authFlows: { userPassword: true, userSrp: true },
      generateSecret: false, // public SPA client
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.EMAIL, cognito.OAuthScope.OPENID, cognito.OAuthScope.PROFILE],
        callbackUrls: [
          props?.domainName ? `https://${props.domainName}/auth/callback` : 'http://localhost:5173/auth/callback',
          ...(props?.stagingDomainName ? [`https://${props.stagingDomainName}/auth/callback`] : []),
        ],
        logoutUrls: [
          props?.domainName ? `https://${props.domainName}/login` : 'http://localhost:5173/login',
          ...(props?.stagingDomainName ? [`https://${props.stagingDomainName}/login`] : []),
        ],
      },
      // NOTE: Google/Apple sign-in ("Continue with Google/Apple" on the Login page)
      // requires registering Cognito as an OAuth client in the Google Cloud Console /
      // Apple Developer portal, then adding a cognito.UserPoolIdentityProviderGoogle /
      // ...Apple construct here with those credentials, and listing them in
      // supportedIdentityProviders below. Left out of this scaffold since it needs
      // your own Google/Apple app credentials. Email/password auth works without it.
    });

    // Hosted UI domain — required for the OAuth redirect flow (social login).
    const userPoolDomain = new cognito.UserPoolDomain(this, 'AutomaxUserPoolDomain', {
      userPool,
      cognitoDomain: { domainPrefix: `automax-${this.account}` }, // must be globally unique
    });

    // ----------------------------------------------------------------------
    // S3 — ad photos (replaces Base44's file storage) + frontend static site
    // ----------------------------------------------------------------------
    const photosBucket = new s3.Bucket(this, 'AutomaxPhotosBucket', {
      bucketName: `automax-photos-${this.account}-${this.region}`,
      cors: [
        {
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedOrigins: ['*'], // tighten to your real domain(s) post-launch
          allowedHeaders: ['*'],
        },
      ],
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    const frontendBucket = new s3.Bucket(this, 'AutomaxFrontendBucket', {
      bucketName: `automax-frontend-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // Using the older, very stable Origin Access Identity pattern here (rather
    // than the newer Origin Access Control constructs) since it's been part of
    // aws-cdk-lib since early CDK v2 and works with any recent version.
    const frontendOai = new cloudfront.OriginAccessIdentity(this, 'FrontendOAI');
    frontendBucket.grantRead(frontendOai);
    const photosOai = new cloudfront.OriginAccessIdentity(this, 'PhotosOAI');
    photosBucket.grantRead(photosOai);

    const certificate = props?.certificateArn
      ? acm.Certificate.fromCertificateArn(this, 'Cert', props.certificateArn)
      : undefined;

    // Browser security headers on every page of the production site. No CSP yet: the site loads fonts and a few pictures from other
    // hosts, so a policy needs its own testing. HSTS is without includeSubDomains/preload on purpose (mail and other subdomains).
    const frontendHeaders = new cloudfront.ResponseHeadersPolicy(this, 'FrontendSecurityHeaders', {
      securityHeadersBehavior: {
        strictTransportSecurity: { accessControlMaxAge: cdk.Duration.days(365), includeSubdomains: false, preload: false, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [{ header: 'Permissions-Policy', value: 'camera=(self), microphone=(), geolocation=()', override: true }],
      },
    });

    // www.automax.ie -> automax.ie (same path and query string), so there is one address for each page
    const wwwRedirect = props?.domainName
      ? new cloudfront.Function(this, 'WwwToApexRedirect', {
          code: cloudfront.FunctionCode.fromInline(
            `function handler(event) {
  var r = event.request;
  var host = r.headers.host && r.headers.host.value;
  if (host !== 'www.${props.domainName}') return r;
  var parts = [];
  for (var k in r.querystring) {
    var q = r.querystring[k];
    if (q.multiValue) { q.multiValue.forEach(function (m) { parts.push(k + '=' + m.value); }); } else { parts.push(k + (q.value === '' ? '' : '=' + q.value)); }
  }
  return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: 'https://${props.domainName}' + r.uri + (parts.length ? '?' + parts.join('&') : '') } } };
}`),
        })
      : undefined;

    const frontendDistribution = new cloudfront.Distribution(this, 'FrontendDistribution', {
      defaultRootObject: 'index.html',
      domainNames: props?.domainName ? [props.domainName, `www.${props.domainName}`] : undefined,
      certificate,
      defaultBehavior: {
        origin: new origins.S3Origin(frontendBucket, { originAccessIdentity: frontendOai }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: frontendHeaders,
        functionAssociations: wwwRedirect ? [{ function: wwwRedirect, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }] : [],
      },
      // SPA routing: unknown paths fall back to index.html for React Router
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: '/index.html' },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html' },
      ],
    });

    const photosDistribution = new cloudfront.Distribution(this, 'PhotosDistribution', {
      defaultBehavior: {
        origin: new origins.S3Origin(photosBucket, { originAccessIdentity: photosOai }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
    });

    // Staging frontend -- same build, deployed separately (see backend/README.md)
    // so it never shares an origin/cache with production. See the prop doc
    // comment above for why this is frontend-only (shared API/DB with prod).
    const stagingFrontendBucket = new s3.Bucket(this, 'AutomaxStagingFrontendBucket', {
      bucketName: `automax-frontend-staging-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const stagingFrontendOai = new cloudfront.OriginAccessIdentity(this, 'StagingFrontendOAI');
    stagingFrontendBucket.grantRead(stagingFrontendOai);

    const stagingCertificate = props?.stagingCertificateArn
      ? acm.Certificate.fromCertificateArn(this, 'StagingCert', props.stagingCertificateArn)
      : undefined;

    const stagingFrontendDistribution = new cloudfront.Distribution(this, 'StagingFrontendDistribution', {
      defaultRootObject: 'index.html',
      domainNames: props?.stagingDomainName ? [props.stagingDomainName] : undefined,
      certificate: stagingCertificate,
      defaultBehavior: {
        origin: new origins.S3Origin(stagingFrontendBucket, { originAccessIdentity: stagingFrontendOai }),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        // Staging needs to reflect a fresh deploy immediately, not wait out
        // production's long cache TTLs -- CACHING_OPTIMIZED respects
        // Cache-Control from S3 (same as prod), but every staging deploy also
        // invalidates the distribution, same as prod's deploy step.
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
      },
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: '/index.html' },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html' },
      ],
    });

    // NOTE: the frontend bucket's *contents* are deliberately not managed by
    // CDK. The site is built and pushed out-of-band -- `aws s3 sync dist/
    // s3://<frontendBucket> --delete` plus a CloudFront invalidation, wired up
    // in .github/workflows/deploy-frontend.yml. An earlier version of this
    // stack had a BucketDeployment here that uploaded a placeholder file; with
    // BucketDeployment's default `prune: true` that meant any later `cdk
    // deploy` would wipe the real synced site. Removed on purpose -- CDK owns
    // the bucket and distribution, the pipeline owns what's in the bucket.

    // ----------------------------------------------------------------------
    // Lambda — shared config + the 9 ported functions + entity CRUD API
    // ----------------------------------------------------------------------
    const entryDir = path.join(__dirname, '..', '..', 'lambda');

    const nodeFnDefaults: Partial<lambdaNode.NodejsFunctionProps> = {
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      // lambda/ lives outside the cdk/ project root (sibling directory in the
      // monorepo), so NodejsFunction can't auto-detect it from cdk/'s own
      // lockfile — point it at lambda/'s lockfile explicitly.
      depsLockFilePath: path.join(entryDir, 'package-lock.json'),
      // Bundle the AWS SDK v3 packages ourselves rather than relying on whichever
      // version happens to ship in the Lambda Node24 base image (safer, and
      // @aws-sdk/s3-request-presigner specifically isn't guaranteed to be present).
      bundling: { minify: true, sourceMap: false, target: 'node24' },
      environment: {
        USERAD_TABLE: userAdTable.tableName,
        MESSAGE_TABLE: messageTable.tableName,
        REVIEW_TABLE: reviewTable.tableName,
        DEALERSTAT_TABLE: dealerStatTable.tableName,
        SEARCHALERT_TABLE: searchAlertTable.tableName,
        REPORTAD_TABLE: reportAdTable.tableName,
        VERIFICATIONCODE_TABLE: verificationCodeTable.tableName,
        USERPROFILE_TABLE: userProfileTable.tableName,
        APPLEPURCHASE_TABLE: applePurchaseTable.tableName,
        PHOTOS_BUCKET: photosBucket.bucketName,
        PHOTOS_CDN_DOMAIN: photosDistribution.distributionDomainName,
        APP_SECRETS_ARN: appSecrets.secretArn,
        USER_POOL_ID: userPool.userPoolId,
        APP_ORIGIN: props?.domainName ? `https://${props.domainName}` : `https://${frontendDistribution.distributionDomainName}`,
      },
    };

    const entityApiFn = new lambdaNode.NodejsFunction(this, 'EntityApiFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'entity-api', 'index.mjs'),
      timeout: cdk.Duration.seconds(10),
      // it reads, sorts and compresses the whole list of live ads; more memory also means a faster processor
      memorySize: 1024,
    } as lambdaNode.NodejsFunctionProps);

    const contactSellerFn = new lambdaNode.NodejsFunction(this, 'ContactSellerFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'contactSeller', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const createCheckoutSessionFn = new lambdaNode.NodejsFunction(this, 'CreateCheckoutSessionFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'createCheckoutSession', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Free launch offer: makes an ad live without payment (limits and on/off switch in _lib/freeListing.mjs).
    const publishFreeAdFn = new lambdaNode.NodejsFunction(this, 'PublishFreeAdFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'publishFreeAd', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const deleteAccountFn = new lambdaNode.NodejsFunction(this, 'DeleteAccountFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'deleteAccount', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const downloadReceiptFn = new lambdaNode.NodejsFunction(this, 'DownloadReceiptFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'downloadReceipt', 'index.mjs'),
      memorySize: 512,
    } as lambdaNode.NodejsFunctionProps);

    const getVehicleDetailsFn = new lambdaNode.NodejsFunction(this, 'GetVehicleDetailsFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'getVehicleDetails', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const sendVerificationCodeFn = new lambdaNode.NodejsFunction(this, 'SendVerificationCodeFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'sendVerificationCode', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const stripeWebhookFn = new lambdaNode.NodejsFunction(this, 'StripeWebhookFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'stripeWebhook', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // iOS equivalent of stripeWebhook -- activates a paid ad after verifying a
    // StoreKit purchase directly with Apple's App Store Server API (Guideline
    // 3.1.1: paid content on iOS must go through In-App Purchase, not Stripe).
    const verifyAppleTransactionFn = new lambdaNode.NodejsFunction(this, 'VerifyAppleTransactionFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'verifyAppleTransaction', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const submitContactFormFn = new lambdaNode.NodejsFunction(this, 'SubmitContactFormFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'submitContactForm', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Public seller facts for the ad page (member since, live ads, total ads). Read-only.
    const getSellerStatsFn = new lambdaNode.NodejsFunction(this, 'GetSellerStatsFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'getSellerStats', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // View and save counters shown to the seller on My Ads. recordAdView is public (anyone can open an
    // ad); toggleAdSave checks the caller's sign-in inside the function.
    const recordAdViewFn = new lambdaNode.NodejsFunction(this, 'RecordAdViewFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'recordAdView', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);
    // Live / sold / expired / removed for the ads in a visitor's Saved Ads (a one-word status only). Read-only.
    const getAdStatusesFn = new lambdaNode.NodejsFunction(this, 'GetAdStatusesFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'getAdStatuses', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);
    const toggleAdSaveFn = new lambdaNode.NodejsFunction(this, 'ToggleAdSaveFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'toggleAdSave', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Public dealer directory (Dealers Garage): traders with at least one live ad. Read-only.
    const listDealersFn = new lambdaNode.NodejsFunction(this, 'ListDealersFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'listDealers', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Public directory of one service category (Rent a Car, Recovery, HGV / Auto Repair): Service Business accounts that are
    // complete, paid up and not hidden. Read-only.
    const listServiceProvidersFn = new lambdaNode.NodejsFunction(this, 'ListServiceProvidersFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'listServiceProviders', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Starts the Stripe payment for a Service Business listing; the paid months are added by stripeWebhook.
    const createServiceCheckoutFn = new lambdaNode.NodejsFunction(this, 'CreateServiceCheckoutFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'createServiceCheckout', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Reviews of a Dealer: public list, and write / reply / report for signed-in users (checked inside the function).
    const dealerReviewsFn = new lambdaNode.NodejsFunction(this, 'DealerReviewsFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'dealerReviews', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Dealer Stats: public visit / click counting, and the dealer's own totals (checked inside the function).
    const dealerStatsFn = new lambdaNode.NodejsFunction(this, 'DealerStatsFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'dealerStats', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const verifyCodeFn = new lambdaNode.NodejsFunction(this, 'VerifyCodeFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'verifyCode', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    const presignUploadFn = new lambdaNode.NodejsFunction(this, 'PresignUploadFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'presignUpload', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Backs base44.auth.updateMe() -- lets a user edit their own profile
    // fields without going through entity-api's admin-only User RLS (which
    // exists specifically to stop self-role-promotion). See index.mjs.
    const updateProfileFn = new lambdaNode.NodejsFunction(this, 'UpdateProfileFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'updateProfile', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);

    // Daily sweep: deletes never-paid 'pending' drafts and marks paid ads
    // 'expired' once their listing period ends (see lambda/adLifecycle).
    // Needs only the UserAd table.
    const adLifecycleFn = new lambdaNode.NodejsFunction(this, 'AdLifecycleFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'adLifecycle', 'index.mjs'),
      timeout: cdk.Duration.seconds(60),
    } as lambdaNode.NodejsFunctionProps);
    userAdTable.grantReadWriteData(adLifecycleFn);
    new events.Rule(this, 'AdLifecycleSchedule', {
      schedule: events.Schedule.cron({ minute: '30', hour: '3' }),
      targets: [new eventsTargets.LambdaFunction(adLifecycleFn)],
    });

    // Daily 3-day warning email for every ad about to reach the end of its paid listing period, whatever the account type
    // (see lambda/adExpiryNotice). Runs at 08:00 UTC, which is 08:00 or 09:00 in Ireland. Reads/marks ads, reads the owner's
    // profile for the email address, sends through Resend (app secrets).
    const adExpiryNoticeFn = new lambdaNode.NodejsFunction(this, 'AdExpiryNoticeFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'adExpiryNotice', 'index.mjs'),
      timeout: cdk.Duration.seconds(60),
    } as lambdaNode.NodejsFunctionProps);
    userAdTable.grantReadWriteData(adExpiryNoticeFn);
    userProfileTable.grantReadData(adExpiryNoticeFn);
    appSecrets.grantRead(adExpiryNoticeFn);
    new events.Rule(this, 'AdExpiryNoticeSchedule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '8' }),
      targets: [new eventsTargets.LambdaFunction(adExpiryNoticeFn)],
    });

    // Saved searches: the signed-in user's searches (list / create / update / remove), and the emails of new matching ads (instant: every 15 min, daily: 09:00 UTC).
    const searchAlertsFn = new lambdaNode.NodejsFunction(this, 'SearchAlertsFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'searchAlerts', 'index.mjs'),
    } as lambdaNode.NodejsFunctionProps);
    searchAlertTable.grantReadWriteData(searchAlertsFn);
    searchAlertTable.grantReadWriteData(deleteAccountFn); // removed with the account
    userProfileTable.grantReadData(searchAlertsFn); // who is calling (getUserFromEvent)
    userAdTable.grantReadData(searchAlertsFn); // the card of the ad an alert was set up from
    const adSearchAlertsFn = new lambdaNode.NodejsFunction(this, 'AdSearchAlertsFn', {
      ...nodeFnDefaults,
      entry: path.join(entryDir, 'adSearchAlerts', 'index.mjs'),
      timeout: cdk.Duration.seconds(120),
    } as lambdaNode.NodejsFunctionProps);
    searchAlertTable.grantReadWriteData(adSearchAlertsFn);
    userAdTable.grantReadData(adSearchAlertsFn);
    userProfileTable.grantReadData(adSearchAlertsFn); // the person's email address
    appSecrets.grantRead(adSearchAlertsFn);
    new events.Rule(this, 'AdSearchAlertsSchedule', {
      schedule: events.Schedule.cron({ minute: '0', hour: '9' }),
      targets: [new eventsTargets.LambdaFunction(adSearchAlertsFn, { event: events.RuleTargetInput.fromObject({ mode: 'daily' }) })],
    });
    // saved searches set to "Instant alerts": looked at every 15 minutes
    new events.Rule(this, 'AdSearchAlertsInstantSchedule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(15)),
      targets: [new eventsTargets.LambdaFunction(adSearchAlertsFn, { event: events.RuleTargetInput.fromObject({ mode: 'instant' }) })],
    });

    // Grant table access
    for (const fn of [
      entityApiFn, contactSellerFn, createCheckoutSessionFn, deleteAccountFn,
      downloadReceiptFn, sendVerificationCodeFn, stripeWebhookFn, verifyCodeFn, presignUploadFn,
      submitContactFormFn, getVehicleDetailsFn, updateProfileFn, verifyAppleTransactionFn, publishFreeAdFn,
    ]) {
      userAdTable.grantReadWriteData(fn);
      messageTable.grantReadWriteData(fn);
      reportAdTable.grantReadWriteData(fn);
      verificationCodeTable.grantReadWriteData(fn);
      userProfileTable.grantReadWriteData(fn);
      appSecrets.grantRead(fn);
    }
    applePurchaseTable.grantReadWriteData(verifyAppleTransactionFn);
    // Reviews: dealerReviews reads who messaged whom (to allow a review) and the profiles, and writes the reviews;
    // deleteAccount removes a user's reviews with the rest of their data.
    reviewTable.grantReadWriteData(dealerReviewsFn);
    reviewTable.grantReadWriteData(deleteAccountFn);
    messageTable.grantReadData(dealerReviewsFn);
    userProfileTable.grantReadData(dealerReviewsFn);
    appSecrets.grantRead(dealerReviewsFn);
    // Dealer Stats: writes its counters, reads who was messaged and the reviews, and the profile (is this a Dealer?).
    dealerStatTable.grantReadWriteData(dealerStatsFn);
    messageTable.grantReadData(dealerStatsFn);
    reviewTable.grantReadData(dealerStatsFn);
    userProfileTable.grantReadData(dealerStatsFn);
    photosBucket.grantReadWrite(entityApiFn);
    photosBucket.grantPut(presignUploadFn);
    deleteAccountFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:AdminDeleteUser'],
        resources: [userPool.userPoolArn],
      })
    );
    // listDealers only reads ads (to find live ones) and the public bits of seller profiles.
    userAdTable.grantReadData(listDealersFn);
    userProfileTable.grantReadData(listDealersFn);
    // listServiceProviders reads the public bits of Service Business profiles; createServiceCheckout reads the caller's
    // profile (is it a complete Service Business?) and the Stripe key.
    userProfileTable.grantReadData(listServiceProvidersFn);
    userProfileTable.grantReadData(createServiceCheckoutFn);
    appSecrets.grantRead(createServiceCheckoutFn);
    // Counters: each only touches the ad table (counts) and, to know who is calling / what they saved, the profile table.
    userAdTable.grantReadData(getAdStatusesFn);
    userAdTable.grantReadWriteData(recordAdViewFn);
    userProfileTable.grantReadData(recordAdViewFn);
    userAdTable.grantReadWriteData(toggleAdSaveFn);
    userProfileTable.grantReadWriteData(toggleAdSaveFn);
    // getSellerStats only reads ads and looks up the seller's join date.
    userAdTable.grantReadData(getSellerStatsFn);
    userProfileTable.grantReadData(getSellerStatsFn); // only the profile photo link is read
    getSellerStatsFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:ListUsers'],
        resources: [userPool.userPoolArn],
      })
    );

    // ----------------------------------------------------------------------
    // API Gateway (HTTP API) — Cognito JWT authorizer on protected routes
    // ----------------------------------------------------------------------
    const httpApi = new apigw.HttpApi(this, 'AutomaxHttpApi', {
      apiName: 'automax-api',
      corsPreflight: {
        // Must be `*`. The web app's origin is https://<domain>, but the native
        // iOS app (Capacitor) sends `Origin: capacitor://<domain>` on every API
        // call -- `iosScheme: 'https'` in capacitor.config.ts is silently
        // discarded because WebKit reserves the https scheme, so Capacitor runs
        // the app from `capacitor://<domain>`. API Gateway HTTP APIs only accept
        // `http(s)://...` or `*` in AllowOrigins and REJECT any custom scheme
        // (`BadRequestException: Invalid format for origin capacitor://...`), so
        // naming the capacitor origin explicitly is impossible -- the deploy
        // fails. `*` is acceptable here: every write route is behind the Cognito
        // JWT authorizer + per-item RLS in the Lambdas, and the only
        // unauthenticated read (GET /entities/UserAd) returns just
        // `status: "active"` public listings.
        allowOrigins: ['*'],
        allowMethods: [apigw.CorsHttpMethod.GET, apigw.CorsHttpMethod.POST, apigw.CorsHttpMethod.PUT, apigw.CorsHttpMethod.DELETE],
        allowHeaders: ['Content-Type', 'Authorization'],
      },
    });

    const jwtAuthorizer = new apigwAuthorizers.HttpUserPoolAuthorizer('CognitoAuthorizer', userPool, {
      userPoolClients: [userPoolClient],
    });

    const route = (
      path_: string,
      method: apigw.HttpMethod,
      fn: lambdaNode.NodejsFunction,
      authRequired: boolean,
    ) => {
      // Construct IDs can't contain '/', '{', or '}' — build a safe, unique one from the route.
      const safeId = `${fn.node.id}Integration${method}${path_}`.replace(/[^A-Za-z0-9]/g, '');
      httpApi.addRoutes({
        path: path_,
        methods: [method],
        integration: new apigwIntegrations.HttpLambdaIntegration(safeId, fn),
        authorizer: authRequired ? jwtAuthorizer : undefined,
      });
    };

    // Generic entity CRUD — auth enforced *inside* the Lambda per-entity RLS rules,
    // so anonymous reads of active ads still work (route itself has no authorizer;
    // the handler reads the Authorization header itself when present).
    route('/entities/{entity}', apigw.HttpMethod.GET, entityApiFn, false);
    route('/entities/{entity}', apigw.HttpMethod.POST, entityApiFn, false);
    route('/entities/{entity}/{id}', apigw.HttpMethod.GET, entityApiFn, false);
    route('/entities/{entity}/{id}', apigw.HttpMethod.PUT, entityApiFn, false);
    route('/entities/{entity}/{id}', apigw.HttpMethod.DELETE, entityApiFn, false);

    route('/functions/contactSeller', apigw.HttpMethod.POST, contactSellerFn, false);
    route('/functions/createCheckoutSession', apigw.HttpMethod.POST, createCheckoutSessionFn, false);
    // Auth enforced inside the Lambda (getUserFromEvent): it checks the caller owns the ad before making it live
    route('/functions/publishFreeAd', apigw.HttpMethod.POST, publishFreeAdFn, false);
    route('/functions/deleteAccount', apigw.HttpMethod.POST, deleteAccountFn, false);
    route('/functions/downloadReceipt', apigw.HttpMethod.POST, downloadReceiptFn, false);
    route('/functions/getVehicleDetails', apigw.HttpMethod.POST, getVehicleDetailsFn, false);
    route('/functions/getSellerStats', apigw.HttpMethod.POST, getSellerStatsFn, false);
    route('/functions/listDealers', apigw.HttpMethod.POST, listDealersFn, false);
    route('/functions/listServiceProviders', apigw.HttpMethod.POST, listServiceProvidersFn, false);
    // Auth enforced inside the Lambda (getUserFromEvent), same as createCheckoutSession
    route('/functions/createServiceCheckout', apigw.HttpMethod.POST, createServiceCheckoutFn, false);
    route('/functions/dealerReviews', apigw.HttpMethod.POST, dealerReviewsFn, false);
    // Auth enforced inside the Lambda (getUserFromEvent): alerts belong to the signed-in user
    route('/functions/searchAlerts', apigw.HttpMethod.POST, searchAlertsFn, false);
    route('/functions/dealerStats', apigw.HttpMethod.POST, dealerStatsFn, false);
    route('/functions/getAdStatuses', apigw.HttpMethod.POST, getAdStatusesFn, false);
    route('/functions/recordAdView', apigw.HttpMethod.POST, recordAdViewFn, false);
    route('/functions/toggleAdSave', apigw.HttpMethod.POST, toggleAdSaveFn, false);
    route('/functions/sendVerificationCode', apigw.HttpMethod.POST, sendVerificationCodeFn, false);
    route('/functions/verifyCode', apigw.HttpMethod.POST, verifyCodeFn, false);
    route('/functions/submitContactForm', apigw.HttpMethod.POST, submitContactFormFn, false);
    route('/functions/updateProfile', apigw.HttpMethod.POST, updateProfileFn, false);
    // Auth enforced inside the Lambda (getUserFromEvent), same as createCheckoutSession —
    // it needs the caller's identity to check ad ownership before activating anything.
    route('/functions/verifyAppleTransaction', apigw.HttpMethod.POST, verifyAppleTransactionFn, false);
    // Stripe webhook is called by Stripe's servers, never the browser — no CORS/auth needed
    route('/webhooks/stripe', apigw.HttpMethod.POST, stripeWebhookFn, false);
    route('/uploads/presign', apigw.HttpMethod.POST, presignUploadFn, false);

    // ----------------------------------------------------------------------
    // Outputs
    // ----------------------------------------------------------------------
    new cdk.CfnOutput(this, 'ApiUrl', { value: httpApi.apiEndpoint });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'UserPoolDomain', { value: `${userPoolDomain.domainName}.auth.${this.region}.amazoncognito.com` });
    new cdk.CfnOutput(this, 'FrontendBucketName', { value: frontendBucket.bucketName });
    new cdk.CfnOutput(this, 'FrontendDistributionDomain', { value: frontendDistribution.distributionDomainName });
    new cdk.CfnOutput(this, 'PhotosBucketName', { value: photosBucket.bucketName });
    new cdk.CfnOutput(this, 'PhotosDistributionDomain', { value: photosDistribution.distributionDomainName });
    new cdk.CfnOutput(this, 'StagingFrontendBucketName', { value: stagingFrontendBucket.bucketName });
    new cdk.CfnOutput(this, 'StagingFrontendDistributionDomain', { value: stagingFrontendDistribution.distributionDomainName });
    new cdk.CfnOutput(this, 'OpsAlertTopicArn', { value: opsAlertTopic.topicArn });
  }
}
