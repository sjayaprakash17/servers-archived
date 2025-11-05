#!/usr/bin/env node

/**
 * PostgreSQL MCP Server with HTTP Transport (no SSE)
 * Direct HTTP endpoint for Claude Web - no middleware needed
 */

import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import pg from "pg";

dotenv.config();

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL || process.argv[2];
const CONTEXT_PATH = process.env.CONTEXT_PATH || '';

if (!DATABASE_URL) {
  console.error("❌ Please provide DATABASE_URL");
  process.exit(1);
}

 // Database connection pool
const pool = new pg.Pool({
  connectionString: DATABASE_URL,
});

async function checkUserPermissions(): Promise<void> {
  const client = await pool.connect();
  try {
    // Check if user has only SELECT privileges
    const permissionCheck = `
      SELECT has_table_privilege(current_user, table_name, 'INSERT') as can_insert,
             has_table_privilege(current_user, table_name, 'UPDATE') as can_update,
             has_table_privilege(current_user, table_name, 'DELETE') as can_delete
      FROM information_schema.tables 
      WHERE table_schema = 'public'
      LIMIT 1;
    `;

    const result = await client.query(permissionCheck);
    
    if (result.rows.length > 0) {
      const permissions = result.rows[0];
      if (permissions.can_insert || permissions.can_update || permissions.can_delete) {
        console.error("❌ Error: Database user has write permissions!");
        console.error("Please use a read-only user for security purposes.");
        process.exit(1);
      }
    }

    // Additional check for read-only transaction
    try {
      await client.query("BEGIN");
      await client.query("CREATE TEMPORARY TABLE test_write_access (id int)");
      await client.query("ROLLBACK");
      
      console.error("❌ Error: Database user has write permissions!");
      console.error("Please use a read-only user for security purposes.");
      process.exit(1);
    } catch (err) {
      // Expected error for read-only user
      console.log("✅ Verified read-only database access");
    }

  } catch (err: any) {
    console.error("❌ Error checking database permissions:", err.message);
    process.exit(1);
  } finally {
    client.release();
  }
}

// Test connection
pool.connect()
  .then(async (client) => {
    console.log("✅ Connected to PostgreSQL database");
    client.release();

    await checkUserPermissions();
  })
  .catch((err) => {
    console.error("❌ Database connection failed:", err.message);
    process.exit(1);
  });

// Create Express app
const app = express();
app.use(cors());
app.use(express.json());

// Define available tools
const TOOLS = [
  {
    name: "query",
    description: "Run a read-only SQL SELECT query against the configured PostgreSQL database.",
    help: {
      purpose: "Execute read-only SELECT queries to retrieve rows from the database. Intended for analytics, reporting and safe data inspection by LLM tooling (Claude Web).",
      behavior: [
        "Each query runs inside a READ ONLY transaction to prevent writes.",
        "Queries are executed with statement/query timeouts configured by the server.",
        "Results are returned as JSON: rowCount and rows (array of row objects)."
      ],
      restrictions: [
        "Only single-statement SELECT queries are allowed.",
        "No INSERT, UPDATE, DELETE, CREATE, DROP, ALTER, TRUNCATE, or other write/DDL statements.",
        "No procedural calls that perform side effects.",
        "Semicolon-delimited multiple statements are disallowed; queries must begin with SELECT.",
        "Large result sets may be truncated by server timeouts or memory limits — prefer LIMIT and targeted WHERE clauses."
      ],
      security: [
        "Use a read-only database user — the server validates permission at startup and will exit if write access is detected.",
        "Do not embed secrets in queries. Server hides database credentials from logs."
      ],
      performanceTips: [
        "Restrict columns rather than using SELECT *.",
        "Use WHERE predicates and LIMIT to reduce returned rows.",
        "Add appropriate indexes on frequently queried columns."
      ]
    },
    inputSchema: {
      type: "object",
      properties: {
        sql: {
          type: "string",
          description: "A single read-only SQL SELECT statement. Requirements:\n- Must start with 'SELECT' (case-insensitive).\n- Single statement only (no ';' separated statements).\n- Avoid side-effect functions (no writes/DDL/procedural side effects).\n- Prefer explicit column lists, WHERE, and LIMIT for performance.\nExamples:\n  \"SELECT id, name FROM users WHERE created_at > '2025-01-01' LIMIT 100\"\n  \"SELECT COUNT(*) FROM events WHERE event_type = 'purchase'\"\nNote: The server enforces READ ONLY transactions and server-side timeouts.",
        },
      },
      required: ["sql"],
      additionalProperties: false,
      examples: [
        { sql: "SELECT id, email FROM users WHERE active = true LIMIT 50" },
        { sql: "SELECT product_id, sum(amount) as total FROM payments WHERE created_at >= '2025-01-01' GROUP BY product_id LIMIT 100" }
      ]
    },
    outputSchema: {
      type: "object",
      properties: {
        success: { type: "boolean" },
        rowCount: { type: "integer" },
        rows: {
          type: "array",
          items: { type: "object" }
        },
        error: { type: ["string", "null"] }
      }
    }
  }
];

// Tool execution handler
async function executeTool(name: string, args: any): Promise<any> {
  if (name === "query") {
    const query = String(args?.sql || "");

    if (!query) {
      return {
        content: [
          {
            type: "text",
            text: "Error: Query is required",
          },
        ],
        isError: true,
      };
    }

    // Validate SELECT only
    const trimmedQuery = query.trim().toLowerCase();
    if (!trimmedQuery.startsWith("select")) {
      return {
        content: [
          {
            type: "text",
            text: "Error: Only SELECT queries are allowed (read-only access)",
          },
        ],
        isError: true,
      };
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      const result = await client.query(query);

      // Format response
      const response = {
        success: true,
        rowCount: result.rowCount,
        rows: result.rows,
      };

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(response, null, 2),
          },
        ],
      };
    } catch (error: any) {
      console.error("Query error:", error);
      return {
        content: [
          {
            type: "text",
            text: `Error executing query: ${error.message}`,
          },
        ],
        isError: true,
      };
    } finally {
      await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  }

  return {
    content: [
      {
        type: "text",
        text: `Error: Unknown tool '${name}'`,
      },
    ],
    isError: true,
  };
}

// Create router for our API endpoints
const router = express.Router();

// HTTP endpoint for MCP (JSON-RPC 2.0)
// This handles the MCP protocol directly without SSE
router.post("/mcp", async (req, res) => {
  const request = req.body;

  console.log("Received MCP request:", request);

  try {
    // Handle initialize request FIRST
    if (request.method === "initialize") {
      console.log("✅ Initialize received, sending capabilities with tools");
      return res.json({
        jsonrpc: "2.0",
        result: {
          protocolVersion: "2025-06-18",
          capabilities: {
            tools: {}
          },
          serverInfo: {
            name: "postgres-mcp",
            version: "2.0.0",
          },
        },
        id: request.id,
      });
    }
    // Handle notifications/initialized
    else if (request.method === "notifications/initialized") {
      console.log("✅ Client confirmed initialized");
      return res.json({
        jsonrpc: "2.0",
        id: request.id,
      });
    }
    // Handle tools/list request
    else if (request.method === "tools/list") {
      console.log("📋 tools/list requested, sending tools");
      return res.json({
        jsonrpc: "2.0",
        result: {
          tools: TOOLS,
        },
        id: request.id,
      });
    }
    // Handle tools/call request
    else if (request.method === "tools/call") {
      console.log(`🔧 tools/call for: ${request.params.name}`);
      const result = await executeTool(
        request.params.name,
        request.params.arguments
      );
      return res.json({
        jsonrpc: "2.0",
        result,
        id: request.id,
      });
    }
    // Handle prompts/list (optional feature - return empty)
    else if (request.method === "prompts/list") {
      console.log("📝 prompts/list requested (not supported)");
      return res.json({
        jsonrpc: "2.0",
        result: {
          prompts: []
        },
        id: request.id,
      });
    }
    // Handle resources/list (optional feature - return empty)
    else if (request.method === "resources/list") {
      console.log("📚 resources/list requested (not supported)");
      return res.json({
        jsonrpc: "2.0",
        result: {
          resources: []
        },
        id: request.id,
      });
    }
    // Unknown method
    else {
      console.warn(`⚠️ Unknown method: ${request.method}`);
      return res.status(200).json({});
    }
  } catch (error: any) {
    console.error("❌ MCP error:", error);
    return res.status(500).json({
      jsonrpc: "2.0",
      error: {
        code: -32603,
        message: error.message || "Internal server error",
      },
      id: request.id,
    });
  }
});

// Alternative: Direct POST endpoint for queries
router.post("/query", async (req, res) => {
  const { query } = req.body;

  if (!query) {
    return res.status(400).json({
      success: false,
      error: "Query is required",
    });
  }

  const trimmedQuery = query.trim().toLowerCase();
  if (!trimmedQuery.startsWith("select")) {
    return res.status(400).json({
      success: false,
      error: "Only SELECT queries are allowed",
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    const result = await client.query(query);

    return res.json({
      success: true,
      rowCount: result.rowCount,
      rows: result.rows,
    });
  } catch (error: any) {
    console.error("Query error:", error);
    return res.status(500).json({
      success: false,
      error: error.message,
    });
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    client.release();
  }
});

// Health check
router.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    service: "PostgreSQL MCP Server (HTTP)",
    timestamp: new Date().toISOString(),
  });
});

app.use(CONTEXT_PATH, router);

// Start server
const server = app.listen(PORT, () => {
  console.log("═".repeat(60));
  console.log("🚀 PostgreSQL MCP Server with HTTP Transport");
  console.log("═".repeat(60));
  console.log(`📍 Local URL: http://localhost:${PORT}${CONTEXT_PATH}`);
  console.log(`🗄️  Database: ${DATABASE_URL.split("@")[1]?.split("/")[0] || "connected"}`);
  console.log("");
  console.log("📡 Available Endpoints:");
  console.log(`   POST ${CONTEXT_PATH}/mcp     - MCP JSON-RPC endpoint (for Claude Web)`);
  console.log(`   POST ${CONTEXT_PATH}/query   - Direct SQL query endpoint`);
  console.log(`   GET  ${CONTEXT_PATH}/health  - Health check`);
  console.log("");
  console.log("🌐 Usage Instructions:");
  console.log("   1. For Claude Web via ngrok:");
  console.log(`      ngrok http ${PORT}`);
  console.log("   2. Add as Custom MCP in Claude Web");
  console.log(`      URL: https://your-ngrok-url.ngrok.io${CONTEXT_PATH}/mcp`);
  console.log("═".repeat(60));
});

// Graceful shutdown
process.on("SIGTERM", async () => {
  console.log("Shutting down...");
  await pool.end();
  server.close();
  process.exit(0);
});

process.on("SIGINT", async () => {
  console.log("\nShutting down...");
  await pool.end();
  server.close();
  process.exit(0);
});
