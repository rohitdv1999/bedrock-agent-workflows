import type { ToolConfiguration } from "@aws-sdk/client-bedrock-runtime";
import { z } from "zod";

const sku = z
  .string()
  .regex(/^[A-Z]{2,4}-\d{3,5}$/, "sku looks like BP-2201")
  .describe("Product SKU, for example BP-2201");

const storeId = z
  .string()
  .regex(/^store-[a-z]+(-[a-z]+)*$/, "storeId looks like store-riverside")
  .describe("Store id, for example store-riverside");

/**
 * Single source of truth for the tool contract: the model sees these names,
 * descriptions and JSON Schemas; the Lambdas validate with the same zod schemas.
 */
export const TOOL_SPECS = {
  lookup_product: {
    description: "Look up a product by SKU: name, brand, category, price and description.",
    requiresApproval: false,
    inputSchema: z.object({ sku }).strict(),
  },
  check_inventory: {
    description:
      "Check how many units of a SKU are in stock. Pass storeId for one store, or omit it to list every store.",
    requiresApproval: false,
    inputSchema: z.object({ sku, storeId: storeId.optional() }).strict(),
  },
  check_compatibility: {
    description: "Check whether a SKU fits a specific vehicle (year, make, model) using the fitment table.",
    requiresApproval: false,
    inputSchema: z
      .object({
        sku,
        vehicle: z
          .object({
            year: z.number().int().min(1990).max(2035),
            make: z.string().min(2).max(40),
            model: z.string().min(1).max(40),
          })
          .strict(),
      })
      .strict(),
  },
  search_knowledge_base: {
    description:
      "Search store policies and buying guides (returns, warranty, hours, how-to). Returns passages with source ids.",
    requiresApproval: false,
    inputSchema: z
      .object({
        query: z.string().min(3).max(300),
        maxResults: z.number().int().min(1).max(5).default(3),
      })
      .strict(),
  },
  create_hold: {
    description:
      "Hold units of a SKU at a store for pickup. This changes state, so a human must approve it before it runs.",
    requiresApproval: true,
    inputSchema: z
      .object({
        sku,
        storeId,
        quantity: z.number().int().min(1).max(10),
        customerRef: z
          .string()
          .regex(/^[A-Za-z0-9_-]{3,40}$/, "customerRef is an opaque id, not a name or contact detail")
          .describe("Opaque customer reference id. Never a name, email or phone number."),
      })
      .strict(),
  },
} as const;

export type ToolName = keyof typeof TOOL_SPECS;
export type ToolInput<N extends ToolName> = z.output<(typeof TOOL_SPECS)[N]["inputSchema"]>;

export const TOOL_NAMES = Object.keys(TOOL_SPECS) as ToolName[];

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(TOOL_SPECS, name);
}

export function requiresApproval(name: string): boolean {
  return isToolName(name) && TOOL_SPECS[name].requiresApproval;
}

/** The `toolConfig` block for a Converse request. */
export function bedrockToolConfig(): ToolConfiguration {
  return {
    tools: TOOL_NAMES.map((name) => {
      const { $schema: _ignored, ...schema } = z.toJSONSchema(TOOL_SPECS[name].inputSchema, { io: "input" }) as Record<
        string,
        unknown
      >;
      return {
        toolSpec: {
          name,
          description: TOOL_SPECS[name].description,
          inputSchema: { json: schema as never },
        },
      };
    }),
  };
}
