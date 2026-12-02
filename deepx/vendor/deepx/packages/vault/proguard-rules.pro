# System APIs are reached by reflection (see hwsec/Hidden.kt); keep nothing
# else special. The platform classes are not ours, so R8 does not touch them.
-keepattributes *Annotation*
