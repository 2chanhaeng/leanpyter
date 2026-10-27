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


if __name__ == "__main__":
    unittest.main()
