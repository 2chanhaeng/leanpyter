import Tests.Crypto
import Tests.Editing
import Tests.Engine
import Tests.Harness
import Tests.Kernel
import Tests.Protocol
import Tests.Web
import Tests.Zmq

def main : IO UInt32 :=
  Tests.runSuites #[Tests.Crypto.suite, Tests.Editing.suite, Tests.Engine.suite,
    Tests.Kernel.suite, Tests.Protocol.suite, Tests.Web.suite, Tests.Zmq.suite]
