# =============================================================================
# ENVIRONMENT CONFIGURATION TEMPLATE
# =============================================================================
# This file serves as a comprehensive template for environment variable configuration.
# Copy this file to .env and fill in the appropriate values for your deployment.
#
# SECURITY NOTICE: Never commit .env files with real credentials to version control!
# Add .env to your .gitignore file immediately.
# =============================================================================

# =============================================================================
# SECTION 1: AI INTEGRATION KEYS
# =============================================================================
# These keys enable various AI services and model integrations.
# Drawing patterns from Microsoft's semantic-kernel and Google's autogen frameworks.

# GEMINI_API_KEY: Required for Gemini AI API calls.
# AI Studio automatically injects this at runtime from user secrets.
# Users configure this via the Secrets panel in the AI Studio UI.
# Pattern: Follows Microsoft's secure secret injection model from semantic-kernel.
GEMINI_API_KEY="YOUR_GEMINI_API_KEY_HERE"

# NVIDIA_API_KEY: Optional NVIDIA NIM Integrate API key (primary LLM when configured).
# NVIDIA_NIM_MODEL: Default NVIDIA NIM model slug.
# Pattern: Mirrors the distributed AI service configuration from Distributed-Cron-Go.
NVIDIA_API_KEY="YOUR_NVIDIA_API_KEY_HERE"
NVIDIA_MODEL="nvidia/nemotron-3.5-bolt-e4b"

# OPENAI_API_KEY: Optional OpenAI API key for alternative LLM provider.
# OPENAI_ORGANIZATION: Optional OpenAI organization ID for multi-tenant setups.
# Pattern: Adapts from Google's autogen multi-provider architecture.
OPENAI_API_KEY="YOUR_OPENAI_API_KEY_HERE"
OPENAI_ORGANIZATION="YOUR_OPENAI_ORGANIZATION_ID"

# ANTHROPIC_API_KEY: Optional Anthropic Claude API key.
# Pattern: Supports multi-LLM fallback chains like in loop-v2.
ANTHROPIC_API_KEY="YOUR_ANTHROPIC_API_KEY_HERE"

# =============================================================================
# SECTION 2: APPLICATION & DEPLOYMENT CONFIGURATION
# =============================================================================
# These variables define the runtime environment and service endpoints.
# Pattern: Follows Next.js and Vercel deployment conventions from vercel/next.js.

# APP_URL: The URL where this applet is hosted.
# AI Studio automatically injects this at runtime with the Cloud Run service URL.
# Used for self-referential links, OAuth callbacks, and API endpoints.
# Pattern: Adapts from AI-Project-Genesis-Scaffold deployment configurations.
APP_URL="YOUR_APP_URL_HERE"

# NEXTAUTH_URL: Required for NextAuth.js authentication callbacks.
# Must match the production URL for OAuth flows to work correctly.
# Pattern: Standard Next.js authentication pattern.
NEXTAUTH_URL="https://your-app.vercel.app"

# NODE_ENV: Node.js environment (development, production, test).
# Pattern: Standard Node.js environment configuration.
NODE_ENV="development"

# PORT: Server port for local development.
# Pattern: Conventional port configuration from Microsoft's PowerToys.
PORT="3000"

# =============================================================================
# SECTION 3: DATABASE & STORAGE CONFIGURATION
# =============================================================================
# These variables manage data persistence and storage backends.
# Pattern: Adapts from Distributed-Cron-Go's database configuration patterns.

# DATABASE_URL: SQLite database path resolved relative to prisma/schema.prisma.
# Default: prisma/dev.db
# Pattern: Prisma ORM standard configuration from AI-Project-Genesis-Scaffold.
DATABASE_URL="file:./dev.db"

# POSTGRES_HOST: PostgreSQL host for production deployments.
# POSTGRES_PORT: PostgreSQL port (default: 5432).
# POSTGRES_USER: PostgreSQL username.
# POSTGRES_PASSWORD: PostgreSQL password.
# POSTGRES_DB: PostgreSQL database name.
# Pattern: Standard PostgreSQL configuration from Spring Boot microservices.
POSTGRES_HOST="localhost"
POSTGRES_PORT="5432"
POSTGRES_USER="your_user"
POSTGRES_PASSWORD="your_password"
POSTGRES_DB="your_database"

# REDIS_URL: Redis connection string for caching and session storage.
# Pattern: Adapts from Distributed-Cron-Go's Redis configuration.
REDIS_URL="redis://localhost:6379"

# =============================================================================
# SECTION 4: AUTHENTICATION & SECURITY
# =============================================================================
# These variables control authentication mechanisms and security settings.
# Pattern: Follows NextAuth.js and JWT best practices from the user's portfolio.

# NEXTAUTH_SECRET: Secret key for NextAuth.js session encryption.
# Generate with: openssl rand -base64 32
# Pattern: Standard NextAuth.js security configuration.
NEXTAUTH_SECRET="your-nextauth-secret-key"

# JWT_SECRET: Secret key for JWT token signing.
# Pattern: Adapts from Spring Security JWT patterns in Distributed-Cron-Go.
JWT_SECRET="your-jwt-secret-key"

# ENCRYPTION_KEY: Key for data encryption at rest.
# Pattern: Follows security patterns from Git-Secret-PII-Sanitizer.
ENCRYPTION_KEY="your-encryption-key"

# =============================================================================
# SECTION 5: MONITORING & OBSERVABILITY
# =============================================================================
# These variables enable monitoring, logging, and tracing capabilities.
# Pattern: Directly adapted from Distributed-Cron-Go's observability stack.

# ENABLE_TRACING: Enable distributed tracing (true/false).
# Pattern: Full-stack traceId implementation from Distributed-Cron-Go.
ENABLE_TRACING="true"

# PROMETHEUS_ENDPOINT: Prometheus metrics endpoint URL.
# Pattern: Prometheus/Grafana monitoring from Distributed-Cron-Go.
PROMETHEUS_ENDPOINT="http://localhost:9090"

# LOG_LEVEL: Logging verbosity (debug, info, warn, error).
# Pattern: Standard logging levels from enterprise Java applications.
LOG_LEVEL="info"

# =============================================================================
# SECTION 6: RATE LIMITING & THROTTLING
# =============================================================================
# These variables control API rate limiting and request throttling.
# Pattern: Gateway rate limiting from Distributed-Cron-Go.

# RATE_LIMIT_ENABLED: Enable rate limiting (true/false).
RATE_LIMIT_ENABLED="true"

# RATE_LIMIT_REQUESTS: Maximum requests per window.
RATE_LIMIT_REQUESTS="100"

# RATE_LIMIT_WINDOW: Rate limit window in seconds.
RATE_LIMIT_WINDOW="60"

# =============================================================================
# SECTION 7: FEATURE FLAGS & EXPERIMENTAL
# =============================================================================
# These variables enable or disable experimental features.
# Pattern: Adapts from loop-v2's autonomous feature management.

# ENABLE_AI_ENHANCEMENT: Enable AI-powered features.
ENABLE_AI_ENHANCEMENT="true"

# ENABLE_RAG: Enable Retrieval-Augmented Generation.
# Pattern: From KronDocs RAG implementation.
ENABLE_RAG="true"

# ENABLE_EMBEDDINGS: Enable local embedding generation.
# Pattern: From KronDocs embeddings configuration.
ENABLE_EMBEDDINGS="true"

# =============================================================================
# SECTION 8: DEVELOPMENT & DEBUGGING
# =============================================================================
# These variables are intended for development and debugging purposes.

# DEBUG_MODE: Enable debug mode (true/false).
# WARNING: Never enable in production!
DEBUG_MODE="false"

# MOCK_AI_RESPONSES: Use mock AI responses for testing.
# Pattern: Testing configuration from loop-test repository.
MOCK_AI_RESPONSES="false"

# SKIP_AUTH: Skip authentication for local development.
# WARNING: Never enable in production!
SKIP_AUTH="false"

# =============================================================================
# SECTION 9: THIRD-PARTY INTEGRATIONS
# =============================================================================
n# These variables enable integration with external services and APIs.

# TWILIO_ACCOUNT_SID: Twilio account SID for SMS notifications.
# TWILIO_AUTH_TOKEN: Twilio authentication token.
# Pattern: Notification service integration from Distributed-Cron-Go.
TWILIO_ACCOUNT_SID="YOUR_TWILIO_ACCOUNT_SID"
TWILIO_AUTH_TOKEN="YOUR_TWILIO_AUTH_TOKEN"

# SENDGRID_API_KEY: SendGrid API key for email delivery.
# Pattern: Email service integration from enterprise applications.
SENDGRID_API_KEY="YOUR_SENDGRID_API_KEY"

# SENTRY_DSN: Sentry DSN for error tracking and monitoring.
# Pattern: Error tracking from modern web applications.
SENTRY_DSN="YOUR_SENTRY_DSN"

# =============================================================================
# SECTION 10: CUSTOM APPLICATION VARIABLES
# =============================================================================
# Add your application-specific environment variables below.
# Example patterns from user's portfolio:

# MAX_CONCURRENT_TASKS: Maximum number of concurrent AI tasks.
# Pattern: From WIRE_ENTROPY task management.
MAX_CONCURRENT_TASKS="5"

# CACHE_TTL: Cache time-to-live in seconds.
# Pattern: From HUXLEY-SINGULARITY-LOOP cache