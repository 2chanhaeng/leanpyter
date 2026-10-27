import Tests.Harness
import Tests.Zmq

def main : IO UInt32 :=
  Tests.runSuites #[Tests.Zmq.suite]
