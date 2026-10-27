"""Runs jupyter_kernel_test's conformance suite against leanpyter."""

import unittest

import jupyter_kernel_test


class LeanpyterKernelTests(jupyter_kernel_test.KernelTests):
    """Protocol conformance checks; samples grow as features land."""

    kernel_name = "leanpyter"
    language_name = "lean4"
    file_extension = ".lean"


if __name__ == "__main__":
    unittest.main()
