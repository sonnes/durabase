declare global {
  namespace Cloudflare {
    interface Env {
      DB: DurableObjectNamespace;
      MAILBOX: DurableObjectNamespace<import("../src").MailboxDO>;
      MAILBOX_FILES: R2Bucket;
      AUTH: DurableObjectNamespace<import("../src").AuthDO>;
      DURABASE_AUTH_SECRET: string;
      FILES: DurableObjectNamespace<import("../src").FilesDO>;
      FILES_BUCKET: R2Bucket;
      DURABASE_LIMIT: import("../src").Limiter;
      DURABASE: DurableObjectNamespace<import("../src").ManagementDO>;
    }
  }
}
export {};
