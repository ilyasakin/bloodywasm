#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bloodywasm.h"

/*
 * Minimal Wasm 1.0 module:
 *   (module (func (export "add") (param i32 i32) (result i32)
 *     local.get 0 local.get 1 i32.add))
 */
static const char ADD_WASM_HEX[] =
    "0061736d01000000"
    "01070160027f7f017f"
    "03020100"
    "070701036164640000"
    "0a09010700200020016a0b";

/*
 * Invalid Wasm 1.0 module (type mismatch: returns i32 for i64 result):
 *   (module (func (export "bad") (param i32) (result i64) local.get 0))
 */
static const char INVALID_WASM_HEX[] =
    "0061736d01000000"
    "01060160017f017e"
    "03020100"
    "070701036261640000"
    "0a0601040020000b";

/*
 * Trapping Wasm 1.0 module:
 *   (module (func (export "boom") unreachable))
 */
static const char TRAP_WASM_HEX[] =
    "0061736d01000000"
    "010401600000"
    "03020100"
    "07080104626f6f6d0000"
    "0a05010300000b";

static char *call_run_json(const char *req_json, size_t initial_cap, bool expect_resize) {
    size_t req_len = strlen(req_json);
    size_t cap = initial_cap > 0 ? initial_cap : 4096;
    uint8_t *buf = (uint8_t *)malloc(cap + 1);
    if (!buf) {
        fprintf(stderr, "FAIL: malloc(%zu) failed\n", cap + 1);
        return NULL;
    }

    int64_t n = bloodywasm_run_json((const uint8_t *)req_json, req_len, buf, cap);
    int32_t trap_code = blood_last_trap_code();
    if (trap_code != 0) {
        fprintf(stderr, "FAIL: unexpected C ABI trap %d: %s\n", trap_code,
                blood_last_trap_msg() ? blood_last_trap_msg() : "(null)");
        free(buf);
        return NULL;
    }

    if (n < 0) {
        size_t needed = (size_t)(-n);
        uint8_t *grown = (uint8_t *)realloc(buf, needed + 1);
        if (!grown) {
            fprintf(stderr, "FAIL: realloc(%zu) failed\n", needed + 1);
            free(buf);
            return NULL;
        }
        buf = grown;
        cap = needed;
        n = bloodywasm_run_json((const uint8_t *)req_json, req_len, buf, cap);
        trap_code = blood_last_trap_code();
        if (trap_code != 0 || n < 0 || (size_t)n != needed) {
            fprintf(stderr, "FAIL: retry failed (n=%lld, needed=%zu, trap=%d)\n",
                    (long long)n, needed, trap_code);
            free(buf);
            return NULL;
        }
    } else if (expect_resize) {
        fprintf(stderr, "FAIL: expected negative resize response for tiny buffer, got %lld\n",
                (long long)n);
        free(buf);
        return NULL;
    }

    buf[n] = '\0';
    return (char *)buf;
}

static bool assert_contains(const char *label, const char *haystack, const char *needle) {
    if (!haystack || !strstr(haystack, needle)) {
        fprintf(stderr, "FAIL [%s]: expected substring %s in:\n  %s\n",
                label, needle, haystack ? haystack : "(null)");
        return false;
    }
    return true;
}

int main(void) {
    int failures = 0;

    if (blood_thread_enter() != 0) {
        fprintf(stderr, "FAIL: blood_thread_enter() returned non-zero\n");
        return 1;
    }

    /* 1. ABI version check */
    uint32_t abi = bloodywasm_abi_version();
    if (abi != 1 || blood_last_trap_code() != 0) {
        fprintf(stderr, "FAIL: bloodywasm_abi_version() = %u (trap=%d)\n",
                abi, blood_last_trap_code());
        failures++;
    } else {
        printf("PASS [abi_version]: v%u\n", abi);
    }

    /* 2. Run add(20, 22) == 42 */
    {
        char req[512];
        snprintf(req, sizeof(req),
                 "{\"wasm_hex\":\"%s\",\"export\":\"add\","
                 "\"args\":[{\"kind\":\"i32\",\"value\":\"20\"},"
                 "{\"kind\":\"i32\",\"value\":\"22\"}]}",
                 ADD_WASM_HEX);
        char *resp = call_run_json(req, 4096, false);
        if (!resp ||
            !assert_contains("add(20,22)", resp, "\"ok\":true") ||
            !assert_contains("add(20,22)", resp, "\"kind\":\"i32\"") ||
            !assert_contains("add(20,22)", resp, "\"value\":\"42\"")) {
            failures++;
        } else {
            printf("PASS [run add(20, 22)]: %s\n", resp);
        }
        free(resp);
    }

    /* 3. Validate valid module */
    {
        char req[512];
        snprintf(req, sizeof(req),
                 "{\"wasm_hex\":\"%s\",\"mode\":\"validate\",\"strict_wasm1\":true}",
                 ADD_WASM_HEX);
        char *resp = call_run_json(req, 4096, false);
        if (!resp || !assert_contains("validate-valid", resp, "\"ok\":true")) {
            failures++;
        } else {
            printf("PASS [validate valid]: %s\n", resp);
        }
        free(resp);
    }

    /* 4. Validate invalid module */
    {
        char req[512];
        snprintf(req, sizeof(req),
                 "{\"wasm_hex\":\"%s\",\"mode\":\"validate\",\"strict_wasm1\":true}",
                 INVALID_WASM_HEX);
        char *resp = call_run_json(req, 4096, false);
        if (!resp ||
            !assert_contains("validate-invalid", resp, "\"ok\":false") ||
            !assert_contains("validate-invalid", resp, "\"trap_kind\":\"validation_error\"")) {
            failures++;
        } else {
            printf("PASS [validate invalid]: %s\n", resp);
        }
        free(resp);
    }

    /* 5. Trap detection (unreachable) */
    {
        char req[512];
        snprintf(req, sizeof(req),
                 "{\"wasm_hex\":\"%s\",\"export\":\"boom\",\"args\":[]}",
                 TRAP_WASM_HEX);
        char *resp = call_run_json(req, 4096, false);
        if (!resp ||
            !assert_contains("trap-unreachable", resp, "\"ok\":false") ||
            !assert_contains("trap-unreachable", resp, "\"trap_kind\":\"unreachable\"")) {
            failures++;
        } else {
            printf("PASS [trap unreachable]: %s\n", resp);
        }
        free(resp);
    }

    /* 6. Output buffer resize protocol (tiny 8-byte buffer -> negative required len -> retry) */
    {
        char req[512];
        snprintf(req, sizeof(req),
                 "{\"wasm_hex\":\"%s\",\"export\":\"add\","
                 "\"args\":[{\"kind\":\"i32\",\"value\":\"100\"},"
                 "{\"kind\":\"i32\",\"value\":\"-58\"}]}",
                 ADD_WASM_HEX);
        char *resp = call_run_json(req, 8, true);
        if (!resp ||
            !assert_contains("resize-retry", resp, "\"ok\":true") ||
            !assert_contains("resize-retry", resp, "\"value\":\"42\"")) {
            failures++;
        } else {
            printf("PASS [buffer resize retry]: %s\n", resp);
        }
        free(resp);
    }

    blood_thread_leave();

    if (failures > 0) {
        fprintf(stderr, "\nC ABI smoke test FAILED (%d failures)\n", failures);
        return 1;
    }
    printf("\nC ABI smoke test PASSED (6/6)\n");
    return 0;
}
