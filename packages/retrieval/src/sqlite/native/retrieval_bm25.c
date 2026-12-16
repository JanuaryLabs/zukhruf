// The native library of @zukhruf/retrieval. SQLite loads it into one
// connection, and it adds the FTS5 auxiliary function
// retrieval_bm25(index, k1, b, scored, w1, w2, …), which scores a row as
// Lucene's BM25Similarity does:
//
//   score = sum over the first `scored` phrases of
//           idf * f / (f + k1 * (1 - b + b * D / avgdl))
//   idf   = ln(1 + (N - n + 0.5) / (n + 0.5))
//   f     = sum over the columns c of w_c * (the times column c holds it)
//
// N is the rows of the index, n the rows that hold the phrase, D the tokens of
// the row, and avgdl the tokens of the index divided by N. w_c is the weight
// of column c, in the column order of the index, and 1 when the call gives
// none, as FTS5's bm25(index, w1, w2, …) weights its columns. It is
// fts5Bm25GetData and fts5Bm25Function of SQLite's ext/fts5/fts5_aux.c with
// four changes: k1 and b come from the arguments, before the weights; the IDF
// is Lucene's, with no clamp, so it is always positive; only the first
// `scored` phrases add, the phrases after them only restrict which rows
// match; a weight that is not a finite number of 0 or more, or more weights
// than columns, is an error. Lucene has no (k1 + 1) factor since 8.0
// (LUCENE-8563), so this has none either.
//
// SQLite makes the name of the entry point from the file name, so the built
// file must be named retrieval_bm25 on every platform.
//
// The Linux library is built with -nostdlib, so no header of a C library is
// here: log comes from zig's compiler-rt, linked into the library, and
// isfinite is a builtin.
#include "sqlite3ext.h"
SQLITE_EXTENSION_INIT1

typedef struct Statistics {
  int phrases;
  int columns;
  double averageLength;
  double *idf;
  double *frequency;
  double *weight;
} Statistics;

static int countRow(const Fts5ExtensionApi *api, Fts5Context *fts,
                    void *rows) {
  (void)api;
  (void)fts;
  (*(sqlite3_int64 *)rows)++;
  return SQLITE_OK;
}

// The statistics of the query, read once and kept as the auxiliary data of
// the query, as fts5Bm25GetData keeps them.
static int statisticsOf(const Fts5ExtensionApi *api, Fts5Context *fts,
                        Statistics **out) {
  Statistics *p = (Statistics *)api->xGetAuxdata(fts, 0);
  if (p != 0) {
    *out = p;
    return SQLITE_OK;
  }
  int phrases = api->xPhraseCount(fts);
  int columns = api->xColumnCount(fts);
  sqlite3_int64 size = (sqlite3_int64)sizeof(Statistics) +
                       (phrases * 2 + columns) * (sqlite3_int64)sizeof(double);
  p = (Statistics *)sqlite3_malloc64((sqlite3_uint64)size);
  if (p == 0) return SQLITE_NOMEM;
  __builtin_memset(p, 0, (unsigned long)size);
  p->phrases = phrases;
  p->columns = columns;
  p->idf = (double *)&p[1];
  p->frequency = &p->idf[phrases];
  p->weight = &p->frequency[phrases];

  sqlite3_int64 rows = 0;
  sqlite3_int64 tokens = 0;
  int rc = api->xRowCount(fts, &rows);
  if (rc == SQLITE_OK) rc = api->xColumnTotalSize(fts, -1, &tokens);
  if (rc == SQLITE_OK) p->averageLength = (double)tokens / (double)rows;
  for (int i = 0; rc == SQLITE_OK && i < phrases; i++) {
    sqlite3_int64 holding = 0;
    rc = api->xQueryPhrase(fts, i, (void *)&holding, countRow);
    if (rc == SQLITE_OK)
      p->idf[i] = __builtin_log(
          1.0 + ((double)rows - (double)holding + 0.5) / ((double)holding + 0.5));
  }
  if (rc != SQLITE_OK) {
    sqlite3_free(p);
    return rc;
  }
  rc = api->xSetAuxdata(fts, p, sqlite3_free);
  if (rc != SQLITE_OK) return rc;
  *out = p;
  return SQLITE_OK;
}

static void retrievalBm25(const Fts5ExtensionApi *api, Fts5Context *fts,
                          sqlite3_context *context, int count,
                          sqlite3_value **arguments) {
  if (count < 3) {
    sqlite3_result_error(
        context, "retrieval_bm25 takes (index, k1, b, scored, w1, w2, ...)", -1);
    return;
  }
  double k1 = sqlite3_value_double(arguments[0]);
  double b = sqlite3_value_double(arguments[1]);
  sqlite3_int64 scored = sqlite3_value_int64(arguments[2]);

  Statistics *p = 0;
  int rc = statisticsOf(api, fts, &p);
  if (rc != SQLITE_OK) {
    sqlite3_result_error_code(context, rc);
    return;
  }
  int weights = count - 3;
  if (weights > p->columns) {
    char *message = sqlite3_mprintf(
        "retrieval_bm25 takes a weight for each column of the index, at most "
        "%d, not %d",
        p->columns, weights);
    sqlite3_result_error(context, message, -1);
    sqlite3_free(message);
    return;
  }
  for (int c = 0; c < p->columns; c++) p->weight[c] = 1.0;
  for (int c = 0; c < weights; c++) {
    sqlite3_value *value = arguments[3 + c];
    int type = sqlite3_value_type(value);
    double w = sqlite3_value_double(value);
    if ((type != SQLITE_INTEGER && type != SQLITE_FLOAT) ||
        !__builtin_isfinite(w) || w < 0.0) {
      char *message = sqlite3_mprintf(
          "retrieval_bm25 takes the weight of column %d as a finite number of "
          "0 or more",
          c + 1);
      sqlite3_result_error(context, message, -1);
      sqlite3_free(message);
      return;
    }
    p->weight[c] = w;
  }
  __builtin_memset(p->frequency, 0, sizeof(double) * (unsigned long)p->phrases);
  int instances = 0;
  rc = api->xInstCount(fts, &instances);
  for (int i = 0; rc == SQLITE_OK && i < instances; i++) {
    int phrase, column, offset;
    rc = api->xInst(fts, i, &phrase, &column, &offset);
    if (rc == SQLITE_OK) p->frequency[phrase] += p->weight[column];
  }
  int length = 0;
  if (rc == SQLITE_OK) rc = api->xColumnSize(fts, -1, &length);
  if (rc != SQLITE_OK) {
    sqlite3_result_error_code(context, rc);
    return;
  }

  double norm = k1 * (1.0 - b + b * (double)length / p->averageLength);
  double score = 0.0;
  for (int i = 0; i < p->phrases && i < scored; i++) {
    double f = p->frequency[i];
    // A row that does not hold the phrase, or holds it only in columns of
    // weight 0, adds nothing; at k1 0, f / (f + 0) would be 0 / 0.
    if (f > 0.0) score += p->idf[i] * f / (f + norm);
  }
  sqlite3_result_double(context, score);
}

#ifdef _WIN32
__declspec(dllexport)
#endif
int sqlite3_retrievalbm_init(sqlite3 *db, char **error,
                             const sqlite3_api_routines *routines) {
  SQLITE_EXTENSION_INIT2(routines);
  // The fts5_api of the connection, as sqlite.org/fts5.html section 7.1
  // gets it.
  fts5_api *fts = 0;
  sqlite3_stmt *statement = 0;
  int rc = sqlite3_prepare_v2(db, "SELECT fts5(?1)", -1, &statement, 0);
  if (rc != SQLITE_OK) return rc;
  sqlite3_bind_pointer(statement, 1, (void *)&fts, "fts5_api_ptr", 0);
  sqlite3_step(statement);
  rc = sqlite3_finalize(statement);
  if (rc != SQLITE_OK) return rc;
  if (fts == 0 || fts->iVersion < 2) {
    *error = sqlite3_mprintf("retrieval_bm25 needs FTS5 version 2 or later");
    return SQLITE_ERROR;
  }
  return fts->xCreateFunction(fts, "retrieval_bm25", 0, retrievalBm25, 0);
}
