import Tests.Crypto
import Tests.Harness
import Tests.Protocol
import Tests.Zmq

def main : IO UInt32 :=
  Tests.runSuites #[Tests.Crypto.suite, Tests.Protocol.suite, Tests.Zmq.suite]
