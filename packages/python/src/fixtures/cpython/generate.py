# /// script
# requires-python = "==3.12.*"
# dependencies = []
# ///
"""Writes expected.json: what CPython 3.12 gives for each case of the tests
of @zukhruf/python. Floats cross as the hex of their 8 bytes, so no float is
rounded on the way. Never edit expected.json by hand; run
`uv run --no-project --python 3.12 generate.py` in this folder."""

import json
import random
import re
import struct
import sys
import unicodedata

assert sys.version_info[:2] == (3, 12), sys.version


def bits(value: float) -> str:
    return struct.pack(">d", value).hex()


def tagged(value):
    """A json.loads value with its Python type written out."""
    if value is None or isinstance(value, bool):
        return {"type": "constant", "value": value}
    if isinstance(value, int):
        return {"type": "int", "digits": str(value)}
    if isinstance(value, float):
        return {"type": "float", "bits": bits(value)}
    if isinstance(value, str):
        return {"type": "str", "code_points": [ord(char) for char in value]}
    if isinstance(value, list):
        return {"type": "list", "items": [tagged(item) for item in value]}
    return {"type": "dict", "items": [[key, tagged(item)] for key, item in value.items()]}


generator = random.Random(42)


def random_double() -> float:
    while True:
        value = struct.unpack(">d", generator.getrandbits(64).to_bytes(8, "big"))[0]
        if value == value and abs(value) != float("inf"):
            return value


sums = [
    [0.1] * 10,
    [1.0, 1e100, 1.0, -1e100],
    [1e308, 1e308, -1e308],
    [-0.0],
    [],
    [0.1, 0.2, 0.3],
    [1e16, 1.0, -1e16],
    [-173723439301235.47, -157001288447995.3, -4.360692165494287e-21],
    [float("inf"), 1.0],
    [float("inf"), float("-inf")],
    [float("nan"), 1.0],
    [1.0, float("-inf")],
    # statistics.fmean (math.fsum) gives 4397822907536522.0 here; sum / len
    # gives 4397822907536521.5.
    [6.999991804172626e-17, 4590793573456045.0, 8602675149153520.0],
] + [
    [generator.uniform(-1e6, 1e6) for _ in range(generator.randrange(1, 40))]
    for _ in range(200)
]

reprs = [
    1.0, 1e16, 1e15, 1e-05, 0.0001, 123456789012345680.0, -0.0, 0.0, 0.1, 1.5,
    100.0, 5e-324, 1.7976931348623157e308, 2.0**53, float("nan"), float("inf"),
    float("-inf"), 123.456, 1234567.125, 0.000123, 99999999999999.98,
] + [random_double() for _ in range(2000)] + [generator.uniform(-1e6, 1e6) for _ in range(500)]

big_int = "9" * 4300
too_big_int = "9" * 4301
texts = [
    '{"b": 1, "10": 2.0, "2": 1.0, "a": 12345678901234567890, "b": 3}',
    "[NaN, Infinity, -Infinity, 1]",
    "1", "1.0", "1e2", "1E2", "-0", "-0.0", "7.0", "1e400", "-1e400",
    '{"a": {"b": [1, 2.5, null, true, false, "x"]}}',
    '"\\ud800"', '"\\ud83d\\ude00"', '"caf\\u00e9"',
    '{"a": "\\"NaN", "b": NaN}',
    '["\\\\", NaN, "Infinity", -Infinity]',
    " \t\n 1 \r",
    big_int,
    "-" + big_int,
    "[" + big_int + "]",
]
errors = {
    '{"a": 1,}': "JSONDecodeError",
    "// note\n1": "JSONDecodeError",
    "{NaN: 1}": "JSONDecodeError",
    "": "JSONDecodeError",
    "[1] [2]": "JSONDecodeError",
    '"\x01"': "JSONDecodeError",
    "nan": "JSONDecodeError",
    too_big_int: "ValueError",
    "-" + too_big_int: "ValueError",
    '{"a": [' + too_big_int + "]}": "ValueError",
    "{'a': 1}": "JSONDecodeError",
    "01": "JSONDecodeError",
    "-": "JSONDecodeError",
    "[1, 2": "JSONDecodeError",
    '{"a": 1': "JSONDecodeError",
    '"abc': "JSONDecodeError",
    "[1, 2,]": "JSONDecodeError",
    "[1,,2]": "JSONDecodeError",
    '"\\x41"': "JSONDecodeError",
    "[-NaN]": "JSONDecodeError",
    "\u00a01": "JSONDecodeError",
}

loads = []
for text in texts:
    loads.append({"text": text, "value": tagged(json.loads(text))})
for text, error in errors.items():
    try:
        json.loads(text)
        raise AssertionError(f"json.loads read {text!r}")
    except json.JSONDecodeError:
        assert error == "JSONDecodeError", text
    except ValueError:
        assert error == "ValueError", text
    loads.append({"text": text, "error": error})

CONTROL = "".join(chr(code) for code in range(0x20))
MIXED = 'a"b\\c/d' + CONTROL + "\x7f~ é￿\U0001f600\ud800z"
INT_LIKE = {"b": 1, "10": [2, {"9": 3, "10": 4}], "9": 5, "a": None}
SHARED_FLOATS = {"café/Choice": 2.0, "plain": 1e-07, "max": 1.7976931348623157e308}
dumps_cases = [
    # Each case: what it proves, the value, json.dumps's keyword arguments.
    ("null, true, false, ints, a float, a string, [] and {} at the root",
     [None, True, False, 0, -5, 12345678901234567890, 1.5, "abc", [], {}], {}),
    ("a dict keeps the order of its keys, integer-like keys too", INT_LIKE, {}),
    ("nested lists and dicts with ', ' and ': '", {"a": [1, {"b": [2.5, "x"]}], "c": {}}, {}),
    ("a string: control characters, U+007F, é, U+FFFF, an astral character and a lone surrogate escape in lowercase hex",
     MIXED, {}),
    ("the keys of a dict escape as its strings do", {MIXED: 1, "é": "😀"}, {}),
    ("ensure_ascii=False escapes only the control characters, the quote and the backslash",
     MIXED, {"ensure_ascii": False}),
    ("ensure_ascii=False keeps the keys of a dict raw", {MIXED: 1, "é": "😀"}, {"ensure_ascii": False}),
    ("sort_keys=True sorts by code point at every depth: '10' before '9'",
     INT_LIKE, {"sort_keys": True}),
    ("sort_keys=True puts an astral key after U+E000 to U+FFFF and a lone surrogate before them",
     {"\U0001f600": 1, "": 2, "￿": 3, "\ud800": 4, "z": 5, "": 6}, {"sort_keys": True}),
    ("sort_keys=True with ensure_ascii=False sorts the same keys and writes them raw",
     {"\U0001f600": 1, "": 2, "￿": 3, "\ud800": 4, "z": 5}, {"sort_keys": True, "ensure_ascii": False}),
    ("indent=2 puts each item on its own line and uses ',' as the item separator",
     {"a": [1, 2], "b": {"c": None}, "d": [], "e": {}}, {"indent": 2}),
    ("indent=0 puts each item on its own line with no spaces", {"a": [1, [2]], "b": {}}, {"indent": 0}),
    ("indent=-1 puts each item on its own line with no spaces", {"a": [1, [2]]}, {"indent": -1}),
    ("indent='\\t' indents with the string as it is", {"a": [1, {"b": 2}]}, {"indent": "\t"}),
    ("indent with explicit separators keeps the space of ', ' before each new line",
     {"a": [1, 2], "b": 3}, {"indent": 2, "separators": (", ", ": ")}),
    ("indent=2 writes an empty list and an empty dict as [] and {}", [[], {}, [[]]], {"indent": 2}),
    ("indent=2 on a scalar writes the scalar alone", 1.5, {"indent": 2}),
    ("separators=(',', ':') writes no spaces", {"a": [1, 2, {"b": None}], "c": "d"}, {"separators": (",", ":")}),
    ("separators=(' ; ', '=') are written as they are", {"a": [1, 2], "b": 3}, {"separators": (" ; ", "=")}),
    ("floats as repr() gives them: -0.0, 5e-324, 1e+16, 1e-07, the largest float, 1.0 apart from the int 1",
     [-0.0, 5e-324, 1e16, 1e-07, 1.7976931348623157e308, 1.0, 1, 0.1, 123456789012345680.0, 2**64], {}),
    ("NaN, Infinity and -Infinity are tokens by default", [float("nan"), float("inf"), float("-inf")], {}),
    ("allow_nan=False refuses NaN", float("nan"), {"allow_nan": False}),
    ("allow_nan=False refuses Infinity inside a list", [1.0, float("inf")], {"allow_nan": False}),
    ("allow_nan=False refuses -Infinity inside a dict", {"a": {"b": float("-inf")}}, {"allow_nan": False}),
    ("allow_nan=False refuses NaN under indent", [float("nan")], {"allow_nan": False, "indent": 2}),
    ("allow_nan=False writes finite floats", [1.5, -0.0], {"allow_nan": False}),
    ("an int of 4300 digits is written", 10**4300 - 1, {}),
    ("a negative int of 4300 digits is written: the sign is not a digit", -(10**4300 - 1), {}),
    ("an int of 4301 digits is refused", 10**4301 - 1, {}),
    ("a negative int of 4301 digits is refused", -(10**4301 - 1), {}),
    ("an int of 4301 digits inside a dict is refused", {"a": [10**4300]}, {}),
    ("indent=2.5 is refused, as ' ' * 2.5 is", [1], {"indent": 2.5}),
    ("indent=2.5 is refused for a scalar too", 1, {"indent": 2.5}),
    # The five places that wrote json.dumps by hand before @zukhruf/python had it.
    ("evals' canonicalJson", {"b": [1, 2.0, "é"], "a": {"z": None, "y": "\U0001f600"}},
     {"sort_keys": True, "separators": (",", ":"), "ensure_ascii": False}),
    ("Venn's decision text", {"query": "café", "k": 3, "scores": [0.5, 1e-07], "meta": {"b": True, "a": None}},
     {"ensure_ascii": False, "sort_keys": True, "allow_nan": False}),
    ("Venn's decision text refuses NaN", {"score": float("nan")},
     {"ensure_ascii": False, "sort_keys": True, "allow_nan": False}),
    ("Venn's index list with int ids and no outcomes", [[3, 1, 2], None], {}),
    ("Venn's index list with int ids and outcomes", [[3, 1, 2], [0, 1, 1]], {}),
    ("Venn's index list with str ids and outcomes", [["b", "a"], [1, 0]], {}),
    ("Venn's calibrations", SHARED_FLOATS, {"indent": 2}),
    ("mteb's result file", {"10": {"main_score": 0.5, "hf_subset": "default"}, "9": [1, 2.0], "task": "é"},
     {"indent": 4}),
    ("mteb's run settings key sorts integer-like keys by code point", INT_LIKE, {"sort_keys": True}),
]


def call_of(options):
    """The json.dumps call of a case, as Python source."""
    return "json.dumps(" + ", ".join(["v"] + [f"{key}={value!r}" for key, value in options.items()]) + ")"


dumps = []
for proves, value, options in dumps_cases:
    # tagged writes the digits of an int over Python's limit too; json.dumps
    # then runs with the default limit of 4300 digits.
    sys.set_int_max_str_digits(0)
    case = {"proves": proves, "call": call_of(options), "value": tagged(value), "options": options}
    sys.set_int_max_str_digits(sys.int_info.default_max_str_digits)
    try:
        case["text"] = [ord(char) for char in json.dumps(value, **options)]
    except (ValueError, TypeError) as error:
        case["error"] = {"type": type(error).__name__, "message": str(error)}
    dumps.append(case)


def ranges(codes):
    """Code points as [first, last] runs, so the file stays small."""
    runs = []
    for code in codes:
        if runs and runs[-1][1] == code - 1:
            runs[-1][1] = code
        else:
            runs.append([code, code])
    return runs


def mean(values):
    """The bits of sum(values) / len(values), or the error that Python raises."""
    try:
        return bits(sum(values) / len(values))
    except ZeroDivisionError:
        return "ZeroDivisionError"


WORD_RE = re.compile(r"\w")

expected = {
    "python": sys.version.split()[0],
    "sums": [
        {
            "values": [bits(value) for value in values],
            "sum": bits(float(sum(values))),
            "prefixes": [bits(float(sum(values[: index + 1]))) for index in range(len(values))],
            "mean": mean(values),
        }
        for values in sums
    ],
    "reprs": [{"bits": bits(value), "repr": repr(value)} for value in reprs],
    "loads": loads,
    "dumps": dumps,
    "isspace": [code for code in range(0x110000) if chr(code).isspace()],
    "unicode": unicodedata.unidata_version,
    "word": ranges(code for code in range(0x110000) if WORD_RE.match(chr(code))),
    "unassigned": ranges(
        code for code in range(0x110000) if unicodedata.category(chr(code)) == "Cn"
    ),
}

with open("expected.json", "w", encoding="ascii") as file:
    json.dump(expected, file, ensure_ascii=True, indent=1)
    file.write("\n")
