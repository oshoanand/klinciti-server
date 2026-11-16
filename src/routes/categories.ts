// import { FastifyInstance } from "fastify";
// import { z } from "zod";
// import { db } from "../db/index.js";
// import {
//   verifyAuth,
//   requireRole,
//   verifyOptionalAuth,
// } from "../middlewares/auth.js";
// import { fetchCached, invalidateKeys } from "../libs/redis.js";

// const CategorySchema = z.object({
//   name: z.string().min(2),
//   slug: z.string().min(2),
//   icon: z.string().url().optional(),
//   image: z.string().url().optional(),
//   parent_id: z.string().optional(),
//   is_active: z.boolean().default(true),
// });

// export default async function categoryRoutes(fastify: FastifyInstance) {
//   // PUBLIC: Get all active categories formatted as a hierarchy
//   fastify.get(
//     "/list",
//     { preHandler: [verifyOptionalAuth] },
//     async (req, reply) => {
//       // Changed cache key to 'active_tree' to avoid conflicts with the old flat cache
//       const categoriesTree = await fetchCached(
//         "categories",
//         "active",
//         async () => {
//           // 1. Fetch ALL active categories from the database at once
//           const allCategories = await db
//             .selectFrom("categories")
//             .selectAll()
//             .where("is_active", "=", true)
//             .orderBy("name", "asc")
//             .execute();

//           // 2. Separate them into Main Categories and Subcategories
//           const mainCategories = allCategories.filter((c) => !c.parent_id);
//           const subCategories = allCategories.filter((c) => c.parent_id);

//           // 3. Nest the subcategories inside their respective parents
//           return mainCategories.map((main) => ({
//             ...main,
//             subcategories: subCategories.filter(
//               (sub) => sub.parent_id === main.id,
//             ),
//           }));
//         },
//       );

//       return reply.send(categoriesTree);
//     },
//   );

//   // ADMIN: Create Category
//   fastify.post<{ Body: z.infer<typeof CategorySchema> }>(
//     "/",
//     { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
//     async (req, reply) => {
//       const data = CategorySchema.parse(req.body);
//       const newCategory = await db
//         .insertInto("categories")
//         .values(data)
//         .returningAll()
//         .executeTakeFirstOrThrow();

//       await invalidateKeys("categories:active");
//       return reply.status(201).send(newCategory);
//     },
//   );

//   // ADMIN: Update Category
//   fastify.patch<{
//     Params: { id: string };
//     Body: z.infer<typeof CategorySchema>;
//   }>(
//     "/:id",
//     { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
//     async (req, reply) => {
//       const { id } = req.params;
//       const data = CategorySchema.parse(req.body);

//       await db
//         .updateTable("categories")
//         .set(data)
//         .where("id", "=", id)
//         .execute();
//       await invalidateKeys("categories:active");

//       return reply.send({ message: "Category updated" });
//     },
//   );

//   // ADMIN: Delete Category
//   fastify.delete<{
//     Params: { id: string };
//   }>(
//     "/:id",
//     { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
//     async (req, reply) => {
//       try {
//         const { id } = req.params;

//         // 1. Check if category exists
//         const category = await (db as any)
//           .selectFrom("categories")
//           .select("id")
//           .where("id", "=", id)
//           .executeTakeFirst();

//         if (!category) {
//           return reply.status(404).send({ error: "Категория не найдена" });
//         }

//         // 2. Prevent deletion if it has nested subcategories
//         const subcategoryCheck = await (db as any)
//           .selectFrom("categories")
//           .select("id")
//           .where("parent_id", "=", id)
//           .limit(1)
//           .executeTakeFirst();

//         if (subcategoryCheck) {
//           return reply.status(400).send({
//             error:
//               "Нельзя удалить родительскую категорию, пока в ней есть подкатегории. Сначала удалите или переместите их.",
//           });
//         }

//         // 3. Prevent deletion if workers are using this category
//         const workerCheck = await (db as any)
//           .selectFrom("worker_categories")
//           .select("worker_id")
//           .where("category_id", "=", id)
//           .limit(1)
//           .executeTakeFirst();

//         if (workerCheck) {
//           return reply.status(400).send({
//             error:
//               "Нельзя удалить эту категорию: к ней уже привязаны профили исполнителей.",
//           });
//         }

//         // 4. Prevent deletion if jobs (orders) are using this category
//         const jobCheck = await (db as any)
//           .selectFrom("job_categories")
//           .select("job_id")
//           .where("category_id", "=", id)
//           .limit(1)
//           .executeTakeFirst();

//         if (jobCheck) {
//           return reply.status(400).send({
//             error: "Нельзя удалить эту категорию: к ней уже привязаны заказы.",
//           });
//         }

//         // 5. Safe to delete (Hard delete)
//         await (db as any)
//           .deleteFrom("categories")
//           .where("id", "=", id)
//           .execute();

//         // 6. Invalidate cache so users immediately see the updated tree
//         await invalidateKeys("categories:active");

//         return reply.send({ message: "Категория успешно удалена" });
//       } catch (error) {
//         req.log.error(error, "Delete Category Error");
//         return reply
//           .status(500)
//           .send({ error: "Внутренняя ошибка сервера при удалении категории" });
//       }
//     },
//   );
// }

import { FastifyInstance } from "fastify";
import { sql } from "kysely";
import { z } from "zod";
import { db } from "../db/index.js";
import {
  verifyAuth,
  requireRole,
  verifyOptionalAuth,
} from "../middlewares/auth.js";
import {
  fetchCached,
  invalidateKeys,
  invalidatePattern,
} from "../libs/redis.js";

const NullableUrlOrString = z.preprocess(
  (val) => (val === "" || val === null ? null : val),
  z.string().nullable().optional(),
);

const CategorySchema = z.object({
  name: z.string().trim().min(2, "Название должно содержать минимум 2 символа"),
  slug: z
    .string()
    .trim()
    .min(2, "Slug должен содержать минимум 2 символа")
    .regex(
      /^[a-z0-9-_]+$/i,
      "Slug может содержать только латинские буквы, цифры, дефис и подчеркивание",
    ),
  icon: NullableUrlOrString,
  image: NullableUrlOrString,
  parent_id: z.preprocess(
    (val) => (val === "" || val === null ? null : String(val).trim()),
    z
      .string()
      .uuid("Некорректный ID родительской категории")
      .nullable()
      .optional(),
  ),
  is_active: z.boolean().default(true),
});

const UpdateCategorySchema = CategorySchema.partial();

export default async function categoryRoutes(fastify: FastifyInstance) {
  // ========================================================
  // 1. PUBLIC: Get all ACTIVE categories formatted as a tree
  // (Used by Customer & Worker Apps)
  // ========================================================
  fastify.get(
    "/list",
    { preHandler: [verifyOptionalAuth] },
    async (req, reply) => {
      try {
        const categoriesTree = await fetchCached(
          "categories",
          "active",
          async () => {
            const allCategories = await db
              .selectFrom("categories")
              .selectAll()
              .where("is_active", "=", true)
              .orderBy("name", "asc")
              .execute();

            const mainCategories = allCategories.filter((c) => !c.parent_id);
            const subCategories = allCategories.filter((c) => c.parent_id);

            return mainCategories.map((main) => ({
              ...main,
              subcategories: subCategories.filter(
                (sub) => sub.parent_id === main.id,
              ),
            }));
          },
        );

        return reply.send(categoriesTree);
      } catch (error) {
        req.log.error(error, "Public Get Categories Error");
        return reply
          .status(500)
          .send({ error: "Ошибка при загрузке категорий" });
      }
    },
  );

  // ========================================================
  // 2. ADMIN: Get ALL categories (Active + Hidden) with usage stats
  // ========================================================
  fastify.get(
    "/admin/list",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR", "SUPPORT"])] },
    async (req, reply) => {
      try {
        const adminTree = await fetchCached(
          "categories",
          "admin_all",
          async () => {
            const [allCategories, workerCounts, jobMainCounts, jobSubCounts] =
              await Promise.all([
                db
                  .selectFrom("categories")
                  .selectAll()
                  .orderBy("name", "asc")
                  .execute(),

                // Count workers per category_id
                db
                  .selectFrom("worker_categories")
                  .select([
                    "category_id",
                    (eb) => eb.fn.count("worker_id").as("count"),
                  ])
                  .groupBy("category_id")
                  .execute(),

                // Count jobs by main category_id
                db
                  .selectFrom("jobs")
                  .select([
                    "category_id",
                    (eb) => eb.fn.count("id").as("count"),
                  ])
                  .where("category_id", "is not", null)
                  .groupBy("category_id")
                  .execute(),

                // Count jobs by unnested subcategory_ids
                sql<{ category_id: string; count: number }>`
                  SELECT unnest(subcategory_ids) AS category_id, COUNT(id)::int AS count
                  FROM jobs
                  WHERE subcategory_ids IS NOT NULL
                  GROUP BY 1
                `.execute(db),
              ]);

            const workerCountMap = new Map<string, number>();
            for (const row of workerCounts) {
              if (row.category_id) {
                workerCountMap.set(
                  String(row.category_id),
                  Number(row.count || 0),
                );
              }
            }

            const jobCountMap = new Map<string, number>();
            for (const row of jobMainCounts) {
              if (row.category_id) {
                jobCountMap.set(
                  String(row.category_id),
                  Number(row.count || 0),
                );
              }
            }
            for (const row of jobSubCounts.rows) {
              if (row.category_id) {
                const prev = jobCountMap.get(String(row.category_id)) || 0;
                jobCountMap.set(
                  String(row.category_id),
                  prev + Number(row.count || 0),
                );
              }
            }

            const enriched = allCategories.map((c) => ({
              ...c,
              workers_count: workerCountMap.get(String(c.id)) || 0,
              jobs_count: jobCountMap.get(String(c.id)) || 0,
            }));

            const mainCategories = enriched.filter((c) => !c.parent_id);
            const subCategories = enriched.filter((c) => c.parent_id);

            return mainCategories.map((main) => ({
              ...main,
              subcategories: subCategories.filter(
                (sub) => sub.parent_id === main.id,
              ),
            }));
          },
        );

        return reply.send(adminTree);
      } catch (error) {
        req.log.error(error, "Admin Get Categories Error");
        return reply
          .status(500)
          .send({ error: "Ошибка при загрузке списка категорий" });
      }
    },
  );

  // ========================================================
  // 3. ADMIN: Create Category or Subcategory
  // ========================================================
  fastify.post<{ Body: z.infer<typeof CategorySchema> }>(
    "/",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req, reply) => {
      try {
        const data = CategorySchema.parse(req.body);

        // If parent_id is provided, ensure parent exists and is a top-level category
        if (data.parent_id) {
          const parent = await db
            .selectFrom("categories")
            .select(["id", "parent_id"])
            .where("id", "=", data.parent_id)
            .executeTakeFirst();

          if (!parent) {
            return reply
              .status(404)
              .send({ error: "Родительская категория не найдена" });
          }
          if (parent.parent_id) {
            return reply.status(400).send({
              error: "Нельзя создавать вложенность глубже 2 уровней",
            });
          }
        }

        const newCategory = await db
          .insertInto("categories")
          .values({
            name: data.name,
            slug: data.slug.toLowerCase(),
            icon: data.icon ?? null,
            image: data.image ?? null,
            parent_id: data.parent_id ?? null,
            is_active: data.is_active,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        await Promise.all([
          invalidateKeys(["categories:active", "categories:admin_all"]),
          invalidatePattern("workers:admin:*"),
        ]);

        return reply.status(201).send(newCategory);
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: error.issues[0]?.message || "Неверные данные" });
        }
        if (error?.code === "23505") {
          return reply.status(409).send({
            error: "Категория с таким Slug или названием уже существует",
          });
        }
        req.log.error(error, "Create Category Error");
        return reply
          .status(500)
          .send({ error: "Ошибка при создании категории" });
      }
    },
  );

  // ========================================================
  // 4. ADMIN: Update Category (Full Edit or Quick Visibility Toggle)
  // ========================================================
  fastify.patch<{
    Params: { id: string };
    Body: z.infer<typeof UpdateCategorySchema>;
  }>(
    "/:id",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req, reply) => {
      try {
        const { id } = req.params;
        const data = UpdateCategorySchema.parse(req.body);

        if (data.parent_id && data.parent_id === id) {
          return reply.status(400).send({
            error: "Категория не может быть родителем самой себя",
          });
        }

        const updatePayload: Record<string, any> = {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.slug !== undefined && { slug: data.slug.toLowerCase() }),
          ...(data.icon !== undefined && { icon: data.icon }),
          ...(data.image !== undefined && { image: data.image }),
          ...(data.parent_id !== undefined && { parent_id: data.parent_id }),
          ...(data.is_active !== undefined && { is_active: data.is_active }),
        };

        const updated = await db
          .updateTable("categories")
          .set(updatePayload)
          .where("id", "=", id)
          .returningAll()
          .executeTakeFirst();

        if (!updated) {
          return reply.status(404).send({ error: "Категория не найдена" });
        }

        await Promise.all([
          invalidateKeys(["categories:active", "categories:admin_all"]),
          invalidatePattern("workers:admin:*"),
        ]);

        return reply.send({
          message: "Категория успешно обновлена",
          data: updated,
        });
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply
            .status(400)
            .send({ error: error.issues[0]?.message || "Неверные данные" });
        }
        if (error?.code === "23505") {
          return reply.status(409).send({
            error: "Категория с таким Slug уже существует",
          });
        }
        req.log.error(error, "Update Category Error");
        return reply
          .status(500)
          .send({ error: "Ошибка при обновлении категории" });
      }
    },
  );

  // ========================================================
  // 5. ADMIN: Delete Category (With Relational Integrity Checks)
  // ========================================================
  fastify.delete<{
    Params: { id: string };
  }>(
    "/:id",
    { preHandler: [verifyAuth, requireRole(["ADMINISTRATOR"])] },
    async (req, reply) => {
      try {
        const { id } = req.params;

        // 1. Verify category exists
        const category = await db
          .selectFrom("categories")
          .select(["id", "name"])
          .where("id", "=", id)
          .executeTakeFirst();

        if (!category) {
          return reply.status(404).send({ error: "Категория не найдена" });
        }

        // 2. Prevent deletion if it has nested subcategories
        const subcategoryCheck = await db
          .selectFrom("categories")
          .select("id")
          .where("parent_id", "=", id)
          .limit(1)
          .executeTakeFirst();

        if (subcategoryCheck) {
          return reply.status(400).send({
            error:
              "Нельзя удалить родительскую категорию, пока в ней есть подкатегории. Сначала удалите или переместите их.",
          });
        }

        // 3. Prevent deletion if workers are linked to this category
        const workerCheck = await db
          .selectFrom("worker_categories")
          .select("worker_id")
          .where("category_id", "=", id)
          .limit(1)
          .executeTakeFirst();

        if (workerCheck) {
          return reply.status(400).send({
            error:
              "Нельзя удалить эту категорию: к ней привязаны профили мастеров. Вместо удаления скройте её (переключатель «Активна»).",
          });
        }

        // 4. Prevent deletion if jobs reference this category in category_id OR subcategory_ids
        const jobCheck = await db
          .selectFrom("jobs")
          .select("id")
          .where((eb) =>
            eb.or([
              eb("category_id", "=", id),
              sql<boolean>`${id} = ANY(subcategory_ids)`,
            ]),
          )
          .limit(1)
          .executeTakeFirst();

        if (jobCheck) {
          return reply.status(400).send({
            error:
              "Нельзя удалить эту категорию: к ней уже привязаны заказы. Вместо удаления скройте её (переключатель «Активна»).",
          });
        }

        // 5. Safe to delete
        await db.deleteFrom("categories").where("id", "=", id).execute();

        await Promise.all([
          invalidateKeys(["categories:active", "categories:admin_all"]),
          invalidatePattern("workers:admin:*"),
        ]);

        return reply.send({ message: "Категория успешно удалена" });
      } catch (error) {
        req.log.error(error, "Delete Category Error");
        return reply
          .status(500)
          .send({ error: "Внутренняя ошибка сервера при удалении категории" });
      }
    },
  );
}
