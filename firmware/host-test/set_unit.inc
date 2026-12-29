// One simulated gate: a whole copy of the sketch in its own namespace. Included once per
// gate by test_sets.cpp, with UN (namespace), UIDX (gate number) and UINO (sketch) set.
namespace UN {
#include UINO
#ifdef UG1
#include "g1_shim.h"
#endif
static void setNumberAndSave(int s) { paramsSetDefaults(); params.setNumber = (uint8_t)s; clampParams(); paramsSave(); }
static int others() { return otherGateCount(millis()); }
static struct Reg { Reg() {
  Unit& u = U[UIDX]; u.setup = setup; u.loop = loop; u.setNum = setNumberAndSave; u.others = others;
  u.off = (int32_t*)&clkOffset; u.sync = (bool*)&timeSynced; u.id = (uint8_t*)&v2GateId; u.build = FW_BUILD;
} } reg;
}
#undef UN
#undef UIDX
