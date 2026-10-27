"""Runs jupyter_kernel_test's conformance suite against leanpyter."""

import unittest

import jupyter_kernel_test


class LeanpyterKernelTests(jupyter_kernel_test.KernelTests):
    """Protocol conformance checks; samples grow as features land."""

    kernel_name = "leanpyter"
    language_name = "lean4"
    file_extension = ".lean"

    code_hello_world = '#eval IO.println "hello, world"'
    code_stderr = "example : Nat := sorry"
    code_generate_error = "example : 1 = 2 := rfl"

    completion_samples = [
        {"text": "example : True := by trivia", "matches": {"trivial"}},
        {"text": "#eval IO.printl", "matches": {"println"}},
    ]
    complete_code_samples = ["#check Nat", "theorem t : True := by\n  trivial\n"]
    incomplete_code_samples = ["def x :=", "theorem t : True := by", "#eval (1 +"]
    invalid_code_samples = ["#eval 1)"]
    code_inspect_sample = "#check Nat.succ"


if __name__ == "__main__":
    unittest.main()
